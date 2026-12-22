(function (root) {
  const FORMAT = "lace-chunks-v1";
  const chunkSize = 16;

  function validate(index) {
    if (!Array.isArray(index?.samples)) throw new Error("样本目录无法读取，请刷新后重试。");
    const ids = new Set();
    for (const sample of index.samples) {
      if (!sample?.id || ids.has(sample.id) || !LacePaths.isSampleFile(sample.file)) {
        throw new Error("样本编号重复或图片路径异常，已停止写入。");
      }
      ids.add(sample.id);
      if (index.format === FORMAT && !/^data\/chunks\/[a-z0-9-]+\.json$/.test(sample.chunk)) {
        throw new Error("样本特征文件路径异常。");
      }
    }
    if (index.format && index.format !== FORMAT) throw new Error("请刷新页面以使用新版目录。");
    return index;
  }

  function append(index, samples, batch) {
    const files = [];
    for (let start = 0; start < samples.length; start += chunkSize) {
      const path = "data/chunks/" + batch + "-" + start + ".json";
      const records = samples.slice(start, start + chunkSize).map(function (sample) {
        const { id, name, file, ...features } = sample;
        index.samples.push({ id, name, file, chunk: path });
        return { id, ...features };
      });
      files.push({ path, text: JSON.stringify(records), label: "正在上传新增花纹特征" });
    }
    index.format = FORMAT;
    validate(index);
    return files;
  }

  async function expand(index, read) {
    validate(index);
    if (!index.format) return index;
    const paths = [...new Set(index.samples.map(s => s.chunk))];
    const blocks = new Map();
    async function load() {
      while (paths.length) {
        const path = paths.shift();
        const records = await read(path);
        blocks.set(path, new Map(records.map(record => [record.id, record])));
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, paths.length) }, load));
    const samples = index.samples.map(({ chunk, id, name, file }) => {
      const features = blocks.get(chunk).get(id);
      if (!features) throw new Error("花纹特征尚未同步，请稍后刷新样品库。");
      return { ...features, id, name, file };
    });
    const { format, ...header } = index;
    return { ...header, samples };
  }

  async function loadPublic() {
    const response = await fetch("data/index.json?t=" + Date.now(), { cache: "no-store" });
    if (!response.ok) throw new Error("无法读取样品库");
    return expand(await response.json(), async function (path) {
      const block = await fetch(path);
      if (!block.ok) throw new Error("特征文件尚未同步，请稍后刷新样品库。");
      return block.json();
    });
  }

  root.LaceCatalog = { append, expand, validate, loadPublic };
  if (typeof module !== "undefined") module.exports = root.LaceCatalog;
})(globalThis);
