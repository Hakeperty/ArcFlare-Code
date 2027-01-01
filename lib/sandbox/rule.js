// What the model in the sandbox may do alone, and what the user is asked about.
//
// Kept on its own, without input, output or state, so that it can be read in
// one sitting.

/**
 * @param {object} a
 * @param {"inside"|"reach"|"click"|"type"} a.action  inside: a command, a file or reading the page
 * @param {string|null} a.site     the public site it concerns; null for a page the sandbox serves itself
 * @param {boolean} [a.allowed]    the user let the sandbox reach this site
 * @param {boolean} [a.trusted]    the user said to stop asking about this site
 * @param {boolean} [a.link]       click: the control is a link, which only goes somewhere
 * @param {boolean} [a.submit]     type: Enter is pressed afterwards
 * @returns {"go"|"ask"}
 */
function decide({ action, site, allowed = false, trusted = false, link = false, submit = false }) {
  if (action === "inside") return "go";
  if (action === "reach") return site && allowed ? "go" : "ask";
  if (!site || trusted) return "go";
  if (action === "click" && link) return "go";
  if (action === "type" && !submit) return "go";   // most pages send nothing until Enter or a button; SECURITY.md has the rest
  return "ask";
}

module.exports = { decide };
