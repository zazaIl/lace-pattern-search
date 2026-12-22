(function () {
  const cfg = window.LACE_CONFIG;

  function explain(response, message, step) {
    const status = response.status;
    const prefix = step + "失败（HTTP " + status + "）。";
    const detail = message ? "GitHub：" + message : "";
    if (status === 401) return prefix + "令牌无效、已过期或已撤销，请在管理页重新验证令牌。";
    if (status === 429 || (status === 403 && (/rate limit|abuse detection/i.test(message) ||
      response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))) {
      return prefix + "GitHub 暂时限制了请求频率，请稍后再试。" + detail;
    }
    if (/GH006|GH013|protected branch|repository rule/i.test(message)) {
      return prefix + "GitHub 的分支规则拒绝了这次写入。" + detail;
    }
    if ((status === 403 || status === 404) && /resource not accessible|permission|write access/i.test(message)) {
      return prefix + "请核对当前令牌所属账号有仓库写权限，且令牌授权了 " + cfg.owner + "/" + cfg.repo + " 的 Contents 读写权限。" + detail;
    }
    if (status === 409 || (status === 422 && /fast.forward|reference update failed/i.test(message))) {
      return prefix + "云端分支可能刚有更新，请重新执行操作。" + detail;
    }
    return prefix + detail + (status === 404 ? "请确认当前令牌可以访问这个仓库。" : "");
  }

  async function gh(token, path, options) {
    const opts = options || {};
    const step = opts.step || "访问 GitHub";
    const res = await fetch("https://api.github.com" + path, {
      method: opts.method || "GET",
      cache: "no-store",
      headers: {
        Accept: opts.accept || "application/vnd.github+json",
        Authorization: "Bearer " + token,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json"
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    }).catch(function () {
      throw new Error(step + "失败。无法连接 GitHub，请检查网络后重试。");
    });
    const text = await res.text();
    let payload = null;
    if (text) {
      try { payload = JSON.parse(text); }
      catch (err) { payload = { message: /^\s*</.test(text) ? "" : text }; }
    }
    if (!res.ok) {
      const message = typeof payload?.message === "string"
        ? payload.message.split(token).join("[已隐藏]").replace(/\s+/g, " ").trim().slice(0, 240)
        : "";
      const error = new Error(explain(res, message, step));
      error.status = res.status;
      throw error;
    }
    return payload;
  }

  async function withRetry(fn) {
    let last;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try { return await fn(); }
      catch (err) {
        last = err;
        if (err.status && err.status < 500 && err.status !== 429) throw err;
        await new Promise(function (resolve) { setTimeout(resolve, 700 * (attempt + 1)); });
      }
    }
    throw last;
  }

  function emptyIndex() {
    return { version: LaceFeatures.VERSION, updated: null, samples: [] };
  }

  function normalizeIndex(index) {
    const samples = Array.isArray(index && index.samples) ? index.samples : [];
    return {
      ...index,
      version: index && Number.isInteger(index.version) ? index.version : LaceFeatures.VERSION,
      updated: index && index.updated ? index.updated : null,
      samples: samples.filter(function (sample) {
        // Keep older feature records so the admin can rebuild them rather than
        // silently dropping the library during an algorithm upgrade.
        return sample && LacePaths.isSampleFile(sample.file);
      })
    };
  }

  async function verify(token) {
    const user = await gh(token, "/user", { step: "验证令牌账号" });
    const repo = await gh(token, "/repos/" + cfg.owner + "/" + cfg.repo, { step: "检查仓库访问权限" });
    if (repo.permissions && repo.permissions.push === false) {
      throw new Error("当前令牌以 " + user.login + " 访问仓库，GitHub 未授予写入权限。请使用拥有仓库写权限的账号创建令牌，并检查令牌是否选中了该仓库。");
    }
    return {
      login: user.login,
      privateRepo: Boolean(repo.private)
    };
  }

  async function readIndex(token, ref = cfg.branch) {
    const data = await gh(token, "/repos/" + cfg.owner + "/" + cfg.repo + "/contents/" + cfg.indexPath + "?ref=" + ref, {
      accept: "application/vnd.github.raw+json", step: "读取样本索引"
    });
    if (!Array.isArray(data?.samples)) throw new Error("读取样本索引失败。GitHub 返回的索引格式不正确。");
    if (data.format) return LaceCatalog.validate(data);
    return normalizeIndex(data);
  }

  async function head(token) {
    const ref = await gh(token, "/repos/" + cfg.owner + "/" + cfg.repo + "/git/ref/heads/" + cfg.branch, { step: "读取仓库分支" });
    return ref.object.sha;
  }

  async function update(token, spec) {
    const blobs = new Map();
    for (let attempt = 0; attempt < 5; attempt++) {
      const parent = await head(token);
      const index = await readIndex(token, parent);
      if (!index.format) throw new Error("目录尚未升级，请刷新后重试。");
      const before = new Set(index.samples.map(s => s.chunk));
      const files = spec.change(index);
      if (!files) return index;
      LaceCatalog.validate(index);
      index.updated = new Date().toISOString();
      const remaining = new Set(index.samples.map(s => s.chunk));
      const deletions = [...(spec.deletions || []), ...[...before].filter(path => !remaining.has(path))];
      files.push({ path: cfg.indexPath, text: JSON.stringify(index, null, 2), label: "正在更新样本目录" });
      try {
        await commitFiles(token, { ...spec, files, deletions, parent, blobs });
        return index;
      } catch (error) {
        if (!error.updatingRef || (error.status && ![409, 422].includes(error.status) && error.status < 500)) throw error;
        const latest = await head(token);
        if (latest === parent || attempt === 4) throw error;
        spec.onProgress?.("正在合并其他用户的新提交…", null);
        await new Promise(resolve => setTimeout(resolve, 250 * (attempt + 1)));
      }
    }
  }

  async function commitFiles(token, spec) {
    const onProgress = spec.onProgress || function () {};
    onProgress("正在读取云端样品库…", null);
    const parent = spec.parent || await head(token);
    const commit = await gh(token, "/repos/" + cfg.owner + "/" + cfg.repo + "/git/commits/" + parent, { step: "读取最新提交" });
    const files = spec.files || [];
    const deletions = spec.deletions || [];
    const tree = [];
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i];
      onProgress(file.label || "正在上传 " + (i + 1) + " / " + files.length, (i + 1) / (files.length + 1));
      const body = file.text != null
        ? { content: file.text, encoding: "utf-8" }
        : { content: file.base64, encoding: "base64" };
      const blob = spec.blobs?.get(file.path) || await withRetry(function () {
        return gh(token, "/repos/" + cfg.owner + "/" + cfg.repo + "/git/blobs", {
          method: "POST", body: body, step: file.text != null ? "上传样本索引" : "上传样品图片"
        });
      });
      if (file.path !== cfg.indexPath) spec.blobs?.set(file.path, blob);
      tree.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
    }
    deletions.forEach(function (path) {
      if (!LacePaths.isSampleFile(path) && !/^data\/chunks\/[a-z0-9-]+\.json$/.test(path)) throw new Error("拒绝删除样品目录以外的文件。");
      tree.push({ path: path, mode: "100644", type: "blob", sha: null });
    });
    onProgress("正在更新索引…", 0.96);
    const nextTree = await gh(token, "/repos/" + cfg.owner + "/" + cfg.repo + "/git/trees", {
      method: "POST",
      step: "整理提交文件",
      body: { base_tree: commit.tree.sha, tree: tree }
    });
    const nextCommit = await gh(token, "/repos/" + cfg.owner + "/" + cfg.repo + "/git/commits", {
      method: "POST",
      step: "创建样本库提交",
      body: { message: spec.message, tree: nextTree.sha, parents: [parent] }
    });
    await gh(token, "/repos/" + cfg.owner + "/" + cfg.repo + "/git/refs/heads/" + cfg.branch, {
      method: "PATCH",
      step: "更新 " + cfg.branch + " 分支",
      body: { sha: nextCommit.sha, force: false }
    }).catch(function (error) {
      error.updatingRef = true;
      throw error;
    });
    onProgress("已写入云端", 1);
    return nextCommit.sha;
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      const reader = new FileReader();
      reader.onload = function () {
        const text = String(reader.result || "");
        resolve(text.slice(text.indexOf(",") + 1));
      };
      reader.onerror = function () { reject(new Error("读取图片失败")); };
      reader.readAsDataURL(blob);
    });
  }

  function rawUrl(path, stamp) {
    return "https://raw.githubusercontent.com/" + cfg.owner + "/" + cfg.repo + "/" + cfg.branch + "/" + path + "?t=" + encodeURIComponent(stamp || "");
  }

  window.LaceGitHub = {
    verify: verify,
    readIndex: readIndex,
    update,
    commitFiles: commitFiles,
    blobToBase64: blobToBase64,
    rawUrl: rawUrl,
    emptyIndex: emptyIndex
  };
})();
