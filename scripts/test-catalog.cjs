const assert = require("node:assert/strict");
const fs = require("node:fs");
global.window = global;
require("../js/config");
const catalog = require("../js/catalog");
require("../js/github");

async function test() {
  const original = require("../data/index.json");
  const expanded = await catalog.expand(original, async path => JSON.parse(fs.readFileSync(path)));
  assert.equal(expanded.samples.length, original.samples.length);
  const additions = Array.from({length:40}, (_, i) => ({
    id:"test"+i, file:"samples/test"+i+".jpg", name:"sample"+i, shape:{v:1}
  }));
  for (const status of [409, 422]) {
    let current = "first";
    const competing = structuredClone(original);
    catalog.append(competing, [{id:"other",file:"samples/other.jpg",name:"other"}], "other");
    let attempts = 0, chunks = 0, saved;
    global.fetch = async (url, options) => {
      const endpoint = new URL(url);
      const body = options.body && JSON.parse(options.body);
      if (endpoint.pathname.includes("/git/ref/")) return Response.json({object:{sha:current}});
      if (endpoint.pathname.includes("/contents/")) {
        assert.equal(endpoint.searchParams.get("ref"), current);
        return Response.json(current === "first" ? original : competing);
      }
      if (endpoint.pathname.includes("/git/commits/")) return Response.json({tree:{sha:current}});
      if (url.endsWith("/git/blobs")) {
        const data = JSON.parse(body.content);
        if (Array.isArray(data)) chunks++;
        else saved = data;
        return Response.json({sha:"blob"});
      }
      if (url.endsWith("/git/trees")) {
        assert.equal(body.base_tree,current);
        assert.equal(body.tree.length,4);
        return Response.json({sha:"tree"});
      }
      if (url.endsWith("/git/commits")) {
        assert.deepEqual(body.parents,[current]);
        return Response.json({sha:"commit"});
      }
      assert.equal(options.method,"PATCH");
      assert.equal(body.force,false);
      attempts++;
      if (attempts === 1) {
        current = "second";
        return Response.json({message:"not a fast forward"},{status});
      }
      return Response.json({});
    };
    const result = await LaceGitHub.update("mock", {
      change(index) { return catalog.append(index, additions, "batch"); }
    });
    assert.equal(attempts,2);
    assert.equal(chunks,3);
    assert.deepEqual(saved,result);
    assert.deepEqual(saved.samples.slice(0,-40), competing.samples);
    assert.deepEqual(saved.samples.slice(-40).map(s=>s.id), additions.map(s=>s.id));
  }
  console.log("Concurrent 409 and 422 writes preserved all records and reused 3 chunks for 40 samples.");
}
test().catch(error => { console.error(error); process.exitCode = 1; });
