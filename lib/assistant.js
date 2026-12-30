'use strict';

// The optional assistant: one agent session with its own folder, for the
// things that are not about a code repository. tailherdr only prepares the
// folder and starts the agent there; what the agent can reach (mail, calendar
// and so on) is set up in the agent tool itself.

const fsp = require('node:fs/promises');
const path = require('node:path');

const TEMPLATE = path.join(__dirname, '..', 'assistant', 'CLAUDE.md');

// Creates the folder and its instructions file if they are missing. A file
// that is already there is the person's own and is never touched.
async function prepareFolder(dir, { repo, filesDir }) {
  await fsp.mkdir(dir, { recursive: true });
  const target = path.join(dir, 'CLAUDE.md');
  const filesNote = filesDir
    ? `When the user asks to see something you made, such as a list, a plan, a picture or a report, save it as a file in \`${filesDir}\`. That is the way to get a file to their phone: tailherdr lists that folder under Files, newest first, and shows pictures, Markdown, plain text and self-contained HTML (no outside scripts, styles or pictures). Do not upload it to a drive or mail it unless the user asks for exactly that. Say in your reply which file you put there.`
    : 'No shared files folder is set up. Save what you make in this folder and say where it is. Do not upload it to a drive or mail it unless the user asks for exactly that.';
  const text = (await fsp.readFile(TEMPLATE, 'utf8')).replaceAll('{{TAILHERDR_REPO}}', repo).replaceAll('{{FILES_NOTE}}', filesNote);
  try {
    await fsp.writeFile(target, text, { flag: 'wx' });
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

// Which panes of a herdr snapshot belong to the assistant: the one whose agent
// runs in its folder, and a plain shell left there. A pane counts by the
// folder it was opened in or the one its program is in now, so the assistant
// is still found while it runs a command somewhere else.
function locate(snapPanes, dir) {
  const here = snapPanes.filter((p) => p.cwd === dir || p.foreground_cwd === dir);
  const agent = here.find((p) => p.agent);
  const shell = here.find((p) => !p.agent);
  return { agent: agent ? agent.pane_id : null, shell: shell ? shell.pane_id : null };
}

module.exports = { prepareFolder, locate, TEMPLATE };
