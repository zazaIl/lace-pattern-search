const assert = require("assert/strict");
const fs = require("fs");
const vm = require("vm");
async function main() {
  let supplied = { version: 2, samples: [{ id: "s001", file: "samples/s001.jpg", patches: [{}] }] };
  let accept;
  let respond = async () => Response.json(supplied);
  const context = {
    window: { LACE_CONFIG: { owner: "test", repo: "test", branch: "main", indexPath: "data/index.json" } },
    LaceFeatures: { VERSION: 5 },
    LacePaths: { isSampleFile: p => /^samples\/[a-z0-9]+\.jpg$/.test(p) },
    fetch: async (url, options) => { accept = options.headers.Accept; return respond(url, options); }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve("../js/github.js"), "utf8"), context);
  const old = await context.window.LaceGitHub.readIndex("test-only");
  assert.equal(old.version, 2, "old index version must not be silently promoted");
  assert.equal(old.samples.length, 1, "older feature records must remain available to rebuild");
  assert.equal(accept, "application/vnd.github.raw+json", "large indices require the raw contents media type");
  supplied = { version: 5, samples: [{ id: "s001", file: "samples/s001.jpg", local: {} }, { id: "unsafe", file: "../private.txt" }] };
  const upgraded = await context.window.LaceGitHub.readIndex("test-only");
  assert.equal(upgraded.version, 5);
  assert.equal(upgraded.samples.length, 1, "unsafe paths must still be excluded");

  respond = async () => Response.json({ message: "Not Found" }, { status: 404 });
  await assert.rejects(context.window.LaceGitHub.readIndex("test-only"), /读取样本索引失败（HTTP 404）/);
  respond = async () => Response.json({ message: "Unexpected payload" });
  await assert.rejects(context.window.LaceGitHub.readIndex("test-only"), /索引格式不正确/);

  const saveIndex = () => context.window.LaceGitHub.commitFiles("test-only", {
    files: [{ path: "data/index.json", text: "{}" }]
  });
  respond = async (url) => {
    if (url.includes("/git/ref/")) return Response.json({ object: { sha: "parent" } });
    if (url.includes("/git/commits/")) return Response.json({ tree: { sha: "tree" } });
    assert(url.endsWith("/git/blobs"));
    return Response.json({ message: "Resource not accessible by personal access token test-only" }, { status: 403 });
  };
  await assert.rejects(saveIndex(), error => {
    assert.match(error.message, /上传样本索引失败（HTTP 403）.*Contents.*Resource not accessible/);
    assert.doesNotMatch(error.message, /test-only/);
    return true;
  });
  respond = async () => Response.json({ message: "Forbidden" }, { status: 403, headers: { "retry-after": "60" } });
  await assert.rejects(saveIndex(), /读取仓库分支失败（HTTP 403）.*限制了请求频率/);
  respond = async () => Response.json({ message: "GH013: Repository rule violations found" }, { status: 422 });
  await assert.rejects(saveIndex(), /分支规则拒绝.*GH013/);
  console.log("Index validation, record preservation and GitHub error reporting tests passed.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
