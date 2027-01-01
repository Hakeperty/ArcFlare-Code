// Runs inside the sandbox: the tools the model works with. Files and commands
// are the agent's own (lib/agent/tools.js) and the browser is the machine
// server's (lib/mcp/browser.js); what is different is where they run.

const { Server } = require("../mcp/server");
const { Browser, render, UNTRUSTED } = require("../mcp/browser");
const { SCHEMAS, makeExecutor } = require("../agent/tools");
const { PORT } = require("./relay");

const WORK = "/work";
const FILE_TOOLS = ["bash", "read_file", "write_file", "edit_file", "list_dir", "glob", "grep"];

/** A control on the page in words, so a person can approve it and a changed page can be noticed. */
const same = (a, b) => !!a && !!b && a.url === b.url && a.label === b.label && a.tag === b.tag;

function createBox({ cwd = WORK, browser } = {}) {
  const server = new Server({ name: "arcflare-sandbox", version: "1" });
  const exec = makeExecutor({ cwd });
  let running = new AbortController();
  let shown = "";   // the address of the page the model was last shown

  for (const name of FILE_TOOLS) {
    const f = SCHEMAS.find((s) => s.function.name === name).function;
    server.tool(name, f.description, f.parameters, (a) => exec(name, a, { signal: running.signal }));
  }

  const page = (p, opts = {}, note = "") => {
    shown = p.url;
    return `${UNTRUSTED}\n${note ? note + "\n" : ""}\n${render(p, opts)}`;
  };
  const obj = (properties, required = []) => ({ type: "object", properties, required });
  const target = { type: "string", description: "The number from the page's list, e.g. \"12\", or the words on it" };

  // Act only on what was looked at: the page the model read, and the control the computer described to the person.
  const check = async (a) => {
    const now = await browser.locate(a.target);
    if (now.url !== shown) throw new Error("the page has changed since you read it. Call browser_read and decide again");
    if (a.expect && !same(a.expect, now)) throw new Error("that control changed before it was used, so nothing was done. Call browser_read and decide again");
    return now;
  };

  server.tool("browser_open", "Open a web page and read it: its text, then a numbered list of the links, buttons and fields on it.",
    obj({ url: { type: "string", description: "The page address, http or https" } }, ["url"]),
    async (a) => page(await browser.open(a.url), a));
  server.tool("browser_read", "Read the current page again, or the next part of a long one.",
    obj({ start: { type: "integer", description: "Character to start from" } }),
    async (a) => page(await browser.read(), a));
  server.tool("browser_click", "Click a link, button or other control on the current page. Returns the page as it is afterwards.",
    obj({ target }, ["target"]),
    async (a) => {
      await check(a);
      const r = await browser.click(a.target);
      return page(r.page, {}, `clicked ${JSON.stringify(r.clicked)}`);
    });
  server.tool("browser_type", "Type into a field on the current page, replacing what is in it. submit presses Enter afterwards.",
    obj({ target, text: { type: "string" }, submit: { type: "boolean", description: "Press Enter after typing" } }, ["target", "text"]),
    async (a) => {
      await check(a);
      const r = await browser.type(a.target, a.text, { submit: a.submit === true });
      return page(r.page, {}, `typed ${r.typed} characters into ${JSON.stringify(r.into)}${a.submit ? " and pressed Enter" : ""}`);
    });
  server.tool("browser_back", "Go back to the previous page.", obj({}), async () => page(await browser.back()));

  // For the computer, not for the model: index.js leaves these two out of the model's list.
  server.tool("_peek", "What a target is, before it is used.", obj({ target }, ["target"]),
    async (a) => JSON.stringify(await check(a)));
  server.tool("_stop", "Stop the running command.", obj({}), async () => { running.abort(); running = new AbortController(); return "stopped"; });
  server.onClose = () => { running.abort(); browser.stop(); };
  return server;
}

if (require.main === module) {
  // Chrome's own sandbox needs rights this container does not have. The container is the boundary here.
  // Chrome also calls home by itself. Sent past the proxy those calls end nowhere, and are not reported as sites the task missed.
  const home = "clients2.google.com;update.googleapis.com;content-autofill.googleapis.com;optimizationguide-pa.googleapis.com";
  // Certificates are checked on the computer (relay.js says why), so the browser need not check the relay's.
  const browser = new Browser({ args: ["--no-sandbox", "--ignore-certificate-errors", `--proxy-server=http://127.0.0.1:${PORT}`, `--proxy-bypass-list=${home}`] });
  createBox({ browser }).listen();
}

module.exports = { createBox, WORK };
