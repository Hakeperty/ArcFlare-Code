// `arcflare engine install`: choosing the archive from the asset names a current llama.cpp release publishes
// (names read from its release.yml / release-publish.yml: macOS arm64 only, CUDA 12.4/12.8 and 13.5, ...).

const test = require("node:test");
const assert = require("node:assert");

const ei = require("../lib/engine-install");

const TAG = "b13368";
const ASSETS = [
  `llama-${TAG}-bin-macos-arm64.tar.gz`,
  `llama-${TAG}-bin-ubuntu-x64.tar.gz`,
  `llama-${TAG}-bin-ubuntu-arm64.tar.gz`,
  `llama-${TAG}-bin-ubuntu-s390x.tar.gz`,
  `llama-${TAG}-bin-ubuntu-26.04-s390x.tar.gz`,
  `llama-${TAG}-bin-ubuntu-zdnn-s390x.tar.gz`,
  `llama-${TAG}-bin-ubuntu-vulkan-x64.tar.gz`,
  `llama-${TAG}-bin-ubuntu-vulkan-arm64.tar.gz`,
  `llama-${TAG}-bin-win-cpu-x64.zip`,
  `llama-${TAG}-bin-win-cpu-arm64.zip`,
  `llama-${TAG}-bin-win-vulkan-x64.zip`,
  `llama-${TAG}-bin-win-vulkan-arm64.zip`,
].map((name) => ({ name, size: 1, browser_download_url: `https://example.invalid/${name}` }));

const pick = (o) => {
  const r = ei.pickAssets(ASSETS, o);
  return [r.variant, r.main.name, ...r.extra.map((x) => x.name)];
};

test("engine install gives an s390x machine the s390x build, never the x64 one", () => {
  assert.deepStrictEqual(pick({ platform: "linux", arch: "s390x", gpu: {} }), ["linux-cpu-s390x", `llama-${TAG}-bin-ubuntu-s390x.tar.gz`]);
});

test("engine install refuses a CPU it has no build for instead of fetching an x64 one", () => {
  for (const arch of ["riscv64", "ppc64"]) {
    assert.throws(() => ei.pickAssets(ASSETS, { platform: "linux", arch, gpu: {} }), /no prebuilt llama\.cpp for \S+ CPUs/);
  }
});

test("engine install on 32-bit Node on 64-bit Windows still gets the x64 build", () => {
  assert.strictEqual(pick({ platform: "win32", arch: "ia32", gpu: { vulkan: true } })[1], `llama-${TAG}-bin-win-vulkan-x64.zip`);
});

test("engine install on an Intel Mac says what to do instead of a bare 'no build'", () => {
  assert.throws(() => ei.pickAssets(ASSETS, { platform: "darwin", arch: "x64" }), /no Intel Mac build.*docs\/install\.md.*set-engine/);
  assert.strictEqual(pick({ platform: "darwin", arch: "arm64" })[0], "macos-arm64");
});
