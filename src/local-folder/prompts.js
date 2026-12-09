// @ts-check

/**
 * @typedef {Object} PromptArgument
 * @property {string} name
 * @property {string} description
 * @property {boolean} [required]
 */

/**
 * @typedef {Object} PromptDefinition
 * @property {string} name
 * @property {string} title
 * @property {string} description
 * @property {PromptArgument[]} arguments
 * @property {(args: Record<string, string>) => string} render
 */

/** @type {readonly PromptDefinition[]} */
export const PROMPTS = Object.freeze([
  {
    name: 'review_diff',
    title: 'Review uncommitted changes',
    description: 'Review the current git changes in a mounted folder for bugs, security and style problems.',
    arguments: [
      { name: 'mount', description: 'Mounted folder name.', required: true },
      { name: 'ref', description: 'Optional git ref to diff against (default: working tree vs HEAD).' },
    ],
    render: (a) =>
      `Review the changes in mount "${a.mount}"${a.ref ? ` against ${a.ref}` : ''}.\n` +
      `1. Call git_status, then git_diff${a.ref ? ` with ref "${a.ref}"` : ''}.\n` +
      '2. For each changed file, read only the touched symbols with read_symbol (not whole files).\n' +
      '3. Report bugs, security issues, missing tests and style problems, ordered by severity, with file:line references.',
  },
  {
    name: 'summarize_mount',
    title: 'Summarize a mounted folder',
    description: 'Produce an architectural overview of a mounted folder using outlines instead of full file reads.',
    arguments: [{ name: 'mount', description: 'Mounted folder name.', required: true }],
    render: (a) =>
      `Summarize the project in mount "${a.mount}".\n` +
      '1. Call list_directory on the mount root and read README/package manifests.\n' +
      '2. Use file_outline on the main entry points; avoid reading entire large files.\n' +
      '3. Describe the purpose, module layout, key dependencies and how to run the tests.',
  },
  {
    name: 'explain_symbol',
    title: 'Explain a symbol',
    description: 'Explain what a function, class or heading does and where it is used.',
    arguments: [
      { name: 'mount', description: 'Mounted folder name.', required: true },
      { name: 'path', description: 'File path inside the mount.', required: true },
      { name: 'symbol', description: 'Symbol or heading name.', required: true },
    ],
    render: (a) =>
      `Explain "${a.symbol}" in ${a.mount}/${a.path}.\n` +
      `1. Call read_symbol for "${a.symbol}".\n` +
      `2. Call search_files for callers of "${a.symbol}".\n` +
      '3. Explain its behaviour, inputs/outputs, edge cases and call sites concisely.',
  },
]);

/**
 * Lists prompts in `prompts/list` shape.
 *
 * @returns {Array<{ name: string, title: string, description: string, arguments: PromptArgument[] }>}
 */
export function listPrompts() {
  return PROMPTS.map((p) => ({ name: p.name, title: p.title, description: p.description, arguments: p.arguments }));
}

/**
 * Renders a prompt for `prompts/get`, validating required arguments.
 *
 * @param {string} name
 * @param {Record<string, unknown>} rawArgs
 * @returns {{ description: string, messages: Array<{ role: 'user', content: { type: 'text', text: string } }> }}
 */
export function getPrompt(name, rawArgs) {
  const prompt = PROMPTS.find((p) => p.name === name);
  if (!prompt) throw new Error(`Unknown prompt "${name}".`);
  /** @type {Record<string, string>} */
  const args = {};
  for (const def of prompt.arguments) {
    const v = rawArgs[def.name];
    if (v === undefined || v === null || String(v).trim() === '') {
      if (def.required) throw new Error(`Missing required argument "${def.name}".`);
      continue;
    }
    args[def.name] = String(v).slice(0, 500);
  }
  return {
    description: prompt.description,
    messages: [{ role: 'user', content: { type: 'text', text: prompt.render(args) } }],
  };
}
