import type { ToolPolicy } from '@backendkit-labs/agent-core';

/**
 * What the analyst may run without asking anyone: it is served over MCP, so there is nobody to ask.
 *
 * - Tools that only read (`readOnly: true`): allowed.
 * - `run_command`: only `git log`, optionally with `-C "<repository>"`, and only with the flags and refs below.
 *   The repository path and the tag come from the MCP caller and go into the prompt, so a command is checked
 *   token by token: no shell characters, no `--output` (it writes a file), no `--ext-diff` (it runs a program).
 * - Anything else (write_file, edit_file, any other command): denied.
 *
 * Since agent-core 0.51 an engine with no policy and no approver refuses every tool that is not `readOnly`.
 */
export function gitAnalystPolicy(): ToolPolicy {
    return {
        decide: (_principal, call) => {
            if (call.tool.readOnly) return { effect: 'allow', reason: 'read-only tool' };
            if (call.tool.name === 'run_command') {
                const why = whyNotGitLog(String(call.args.command ?? ''));
                return why ? { effect: 'deny', reason: `run_command: ${why}` } : { effect: 'allow', reason: 'git log' };
            }
            return { effect: 'deny', reason: `"${call.tool.name}" is not something the git analyst does` };
        },
    };
}

const FLAG = /^(?:-\d{1,4}|--(?:oneline|no-merges|reverse|decorate|stat|shortstat)|--(?:max-count|since|until)=[\w.:-]+)$/;
const REF = /^[A-Za-z0-9_][\w./-]*(?:\.\.[A-Za-z0-9_][\w./-]*)?$/;

/** Why `command` is not an allowed `git log`, or undefined when it is. */
export function whyNotGitLog(command: string): string | undefined {
    // One line, words separated by spaces: a newline (or any control or line-separator character) starts a second command in sh.
    if (/[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(command)) return 'the command has control or line-break characters';
    const m = /^git +(?:-C +(?:"([^"]*)"|([^ "]+)) +)?log( .*)?$/.exec(command.trim());
    if (!m) return 'only "git [-C <repository>] log ..." is allowed';
    // The path is listed in, not filtered out: a shell has too many expansions to name them all (globs, braces {a,b}, ~, $).
    // Letters, digits, _ . / : - and \ (Windows), and a space only inside quotes; never ending in \ (it would escape the quote).
    // ~ only inside a name (C:/Users/AB~1.CUE): a shell expands it only at the start of a word.
    if ((m[1] ?? m[2] ?? '').startsWith('~')) return 'the repository path starts with ~';
    if (m[1] !== undefined && !/^[A-Za-z0-9_./:~\\ -]*[A-Za-z0-9_./:~-]$/.test(m[1])) return 'the repository path has characters other than letters, digits and _ . / : - \\ or space';
    if (m[2] !== undefined && !/^[A-Za-z0-9_./:~\\-]*[A-Za-z0-9_./:~-]$/.test(m[2])) return 'the repository path has characters other than letters, digits and _ . / : - \\';
    for (const token of (m[3] ?? '').trim().split(/ +/).filter(Boolean)) {
        if (token.startsWith('-') ? !FLAG.test(token) : !REF.test(token)) return `"${token}" is not an allowed git log argument`;
    }
    return undefined;
}
