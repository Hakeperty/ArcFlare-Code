// `arcflare sandbox` through a real container, without a model: builds the
// image and checks that the sandbox works and that it is closed. Needs Docker
// and the internet. Run: node scripts/e2e-sandbox.js

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const sandbox = require("../lib/sandbox");

(async () => {
  const docker = sandbox.findDocker();
  const tag = sandbox.ensureImage(docker);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "af-work-"));
  const input = fs.mkdtempSync(path.join(os.tmpdir(), "af, input-"));
  fs.writeFileSync(path.join(input, "a.txt"), "hello");
  const policy = new sandbox.Policy();
  const box = await sandbox.open({ docker, tag, work, input, policy });
  const asked = [];
  const t = sandbox.makeTools({ list: box.tools, call: box.call, policy, ask: async (q) => { asked.push(q); return "y"; } });
  const has = async (name, args, re) => {
    const out = await t.run(name, args);
    assert.match(out, re, `${name} ${JSON.stringify(args)}\n${out}`);
    console.log(`ok  ${name} ${JSON.stringify(args).slice(0, 90)}`);
  };
  try {
    await has("bash", { command: "cat /input/a.txt && echo hi > out.txt" }, /hello/);
    assert.equal(fs.readFileSync(path.join(work, "out.txt"), "utf8"), "hi\n");
    await has("bash", { command: "echo x > /input/b" }, /Read-only/);
    await has("bash", { command: "ls /sys/class/net" }, /^lo$/);
    await has("bash", { command: "curl -sS -m 10 --noproxy '*' https://1.1.1.1" }, /exit [1-9]/);
    await has("bash", { command: "curl -sS -m 10 http://169.254.169.254/" }, /not a site/);
    await has("bash", { command: "curl -sS -m 10 https://example.com" }, /Not reached.*example\.com/);
    assert.deepEqual(asked, []);
    await has("write_file", { path: "index.html", content: "<title>T</title><button onclick=\"document.title='pressed'\">Go</button>" }, /wrote/);
    await has("bash", { command: "(python3 -m http.server 8000 >/dev/null 2>&1 &) ; sleep 1; git --version" }, /git version/);
    await has("browser_open", { url: "http://localhost:8000/" }, /\[1\] button "Go"/);
    await has("browser_click", { target: "1" }, /pressed/);
    assert.deepEqual(asked, []);
    await has("browser_open", { url: "https://example.com/" }, /Example Domain/);
    await has("bash", { command: "curl -sS -m 20 https://example.com" }, /Example Domain/);
    await has("bash", { command: "curl -sS -m 20 -H 'Host: www.iana.org' https://example.com; curl -sS -m 20 --connect-to www.iana.org:443:example.com:443 https://www.iana.org" }, /Example Domain[^]*www\.iana\.org is not a site/);
    assert.deepEqual(asked, ["Let the sandbox reach example.com?"]);
    await has("allow_site", { site: "pypi.org" }, /can be reached/);
    await has("allow_site", { site: "files.pythonhosted.org" }, /can be reached/);
    await has("allow_site", { site: "github.com" }, /can be reached/);
    await has("bash", { command: "python3 -c \"import urllib.request as u; print(u.urlopen('https://pypi.org/simple/six/').status)\"" }, /^200/);
    await has("bash", { command: "git clone -q --depth 1 https://github.com/octocat/Hello-World.git && ls Hello-World" }, /README/);
  } finally { box.close(); }
  console.log("the sandbox works and is closed");
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
