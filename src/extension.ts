import * as vscode from 'vscode';
import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

interface LineBlame {
  hash: string;
  author: string;
  authorMail: string;
  authorTime: number; // unix 秒
  authorTz: string;
  committer: string;
  summary: string;
  uncommitted: boolean;
}

interface BlameCacheEntry {
  docVersion: number;
  map: Map<number, LineBlame>;
}

const ZERO_HASH = '0'.repeat(40);

let decorationType: vscode.TextEditorDecorationType;
let statusBarItem: vscode.StatusBarItem;
const blameCache = new Map<string, BlameCacheEntry>();
let enabled = true;
let showInline = true;

function cfg<T>(key: string, def: T): T {
  return vscode.workspace.getConfiguration('gitHover').get<T>(key, def);
}

/** 读取「按资源（项目/文件夹）」作用域的配置：
 * 工作区/文件夹设置 > 用户（全局）设置，天然支持按项目覆盖全局规则。 */
function cfgFor<T>(uri: vscode.Uri, key: string, def: T): T {
  return vscode.workspace.getConfiguration('gitHover', uri).get<T>(key, def);
}

// ---------------- Issue Linking（参考 Git Graph） ----------------

/** 用户配置的 issue 链接规则：pattern 为正则，url 中用 $1..$9 引用捕获组 */
interface IssueLinkingRule {
  pattern: string;
  url: string;
}

interface CompiledIssueRule {
  regex: RegExp;
  url: string;
}

/** 按 repo 根目录缓存「远程自动探测」出的规则（null 表示探测过但失败） */
const autoDetectRuleCache = new Map<string, CompiledIssueRule[] | null>();

function compileIssueRules(raw: IssueLinkingRule[]): CompiledIssueRule[] {
  const out: CompiledIssueRule[] = [];
  for (const r of raw) {
    if (!r || typeof r.pattern !== 'string' || typeof r.url !== 'string') {
      continue;
    }
    if (!r.pattern || !r.url) {
      continue;
    }
    try {
      out.push({ regex: new RegExp(r.pattern, 'gu'), url: r.url });
    } catch {
      // 无效正则：忽略该条规则
    }
  }
  return out;
}

/** 解析 git 远程地址（支持 ssh 与 https 形式），返回 { host, ownerRepo } */
function parseRemoteUrl(
  remote: string
): { host: string; ownerRepo: string } | undefined {
  const trimmed = remote.trim();
  // git@host:owner/repo(.git)
  let m = trimmed.match(/^[\w.-]+@([\w.-]+):(.+?)(?:\.git)?\/?$/);
  if (m) {
    return { host: m[1], ownerRepo: m[2] };
  }
  // http(s)://host/owner/repo(.git) 或 ssh://git@host/owner/repo(.git)
  m = trimmed.match(/^(?:https?|ssh|git):\/\/(?:[\w.-]+@)?([\w.-]+(?::\d+)?)\/(.+?)(?:\.git)?\/?$/);
  if (m) {
    return { host: m[1].replace(/:\d+$/, ''), ownerRepo: m[2] };
  }
  return undefined;
}

/** 未配置规则时，根据 origin 远程自动生成常见平台（GitHub/GitLab/Gitee）的默认规则 */
async function autoDetectIssueRules(repo: string): Promise<CompiledIssueRule[]> {
  if (autoDetectRuleCache.has(repo)) {
    return autoDetectRuleCache.get(repo) ?? [];
  }
  let rules: CompiledIssueRule[] | null = null;
  try {
    const remote = (await runGit(['remote', 'get-url', 'origin'], repo)).trim();
    const parsed = parseRemoteUrl(remote);
    if (parsed) {
      const { host, ownerRepo } = parsed;
      let raw: IssueLinkingRule | undefined;
      if (/(^|\.)github\.com$/i.test(host)) {
        raw = {
          pattern: '#(\\d+)',
          url: `https://${host}/${ownerRepo}/issues/$1`,
        };
      } else if (/gitlab/i.test(host)) {
        raw = {
          pattern: '#(\\d+)',
          url: `https://${host}/${ownerRepo}/-/issues/$1`,
        };
      } else if (/(^|\.)gitee\.com$/i.test(host)) {
        // Gitee 的 issue 号形如 #I6XYZA（也兼容纯数字）
        raw = {
          pattern: '#(I[0-9A-Z]+|\\d+)',
          url: `https://${host}/${ownerRepo}/issues/$1`,
        };
      }
      if (raw) {
        rules = compileIssueRules([raw]);
      }
    }
  } catch {
    // 无 origin 远程或 git 调用失败
  }
  autoDetectRuleCache.set(repo, rules);
  return rules ?? [];
}

/** 取当前文档生效的 issue 规则：项目/全局配置优先，未配置且开启自动探测时回退到远程探测 */
async function getIssueRules(
  docUri: vscode.Uri,
  repo: string
): Promise<CompiledIssueRule[]> {
  if (!cfgFor<boolean>(docUri, 'issueLinking.enabled', true)) {
    return [];
  }
  const raw = cfgFor<IssueLinkingRule[]>(docUri, 'issueLinking.rules', []);
  const compiled = compileIssueRules(Array.isArray(raw) ? raw : []);
  if (compiled.length > 0) {
    return compiled;
  }
  if (cfgFor<boolean>(docUri, 'issueLinking.autoDetect', true)) {
    return autoDetectIssueRules(repo);
  }
  return [];
}

/** 用捕获组替换 url 模板中的 $0..$9 占位符 */
function buildIssueUrl(urlTemplate: string, match: RegExpExecArray): string {
  return urlTemplate.replace(/\$(\d)/g, (_, g) => {
    const idx = parseInt(g, 10);
    return match[idx] !== undefined ? encodeURIComponent(match[idx]).replace(/%2F/gi, '/') : '';
  });
}

interface IssueMatch {
  start: number;
  end: number;
  text: string;
  url: string;
}

/** 在纯文本中找出所有 issue 匹配（多规则合并，去重叠，前面的规则优先） */
function findIssueMatches(text: string, rules: CompiledIssueRule[]): IssueMatch[] {
  const matches: IssueMatch[] = [];
  for (const rule of rules) {
    rule.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.regex.exec(text)) !== null) {
      if (m[0].length === 0) {
        rule.regex.lastIndex++; // 防空匹配死循环
        continue;
      }
      const start = m.index;
      const end = m.index + m[0].length;
      // 与已有匹配重叠则跳过（先出现的规则优先）
      if (!matches.some((x) => start < x.end && end > x.start)) {
        matches.push({ start, end, text: m[0], url: buildIssueUrl(rule.url, m) });
      }
    }
  }
  matches.sort((a, b) => a.start - b.start);
  return matches;
}

/** 把纯文本转成 markdown：issue 号渲染为可点击链接，其余部分做 markdown 转义 */
function linkifyIssues(text: string, rules: CompiledIssueRule[]): string {
  const matches = findIssueMatches(text, rules);
  if (matches.length === 0) {
    return escapeMd(text);
  }
  let out = '';
  let pos = 0;
  for (const m of matches) {
    out += escapeMd(text.slice(pos, m.start));
    out += `[${escapeMd(m.text)}](${m.url})`;
    pos = m.end;
  }
  out += escapeMd(text.slice(pos));
  return out;
}

async function runGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

async function findRepoRoot(fileUri: vscode.Uri): Promise<string | undefined> {
  try {
    const cwd = path.dirname(fileUri.fsPath);
    const out = await runGit(['rev-parse', '--show-toplevel'], cwd);
    return out.trim();
  } catch {
    return undefined;
  }
}

/** 解析 `git blame --line-porcelain` 输出，按最终文件行号建立映射 */
function parsePorcelain(output: string): Map<number, LineBlame> {
  const map = new Map<number, LineBlame>();
  const lines = output.split('\n');
  let cur: Partial<LineBlame> & { line?: number } = {};

  const flush = () => {
    if (cur && typeof cur.line === 'number') {
      const entry: LineBlame = {
        hash: cur.hash ?? '',
        author: cur.author ?? '',
        authorMail: cur.authorMail ?? '',
        authorTime: cur.authorTime ?? 0,
        authorTz: cur.authorTz ?? '',
        committer: cur.committer ?? cur.author ?? '',
        summary: cur.summary ?? '',
        uncommitted: (cur.hash ?? '') === ZERO_HASH,
      };
      map.set(cur.line, entry);
    }
  };

  for (const raw of lines) {
    // git blame --line-porcelain 格式：
    //   group 首行 = `hash orig final num`（4 字段），续行 = `hash final`（2 字段）
    //   旧正则要求 3 个数字，会把所有续行（2 字段）漏掉，导致大量行没有 blame。
    const header = raw.match(/^\^?([0-9a-f]{40})((?: \d+){1,3})$/);
    if (header) {
      flush();
      const nums = header[2].trim().split(/\s+/).map(Number);
      // 4 字段取第 2 个数(final)；2 字段(续行)取唯一的数(final)
      const finalLine = nums.length >= 2 ? nums[1] : nums[0];
      cur = { hash: header[1], line: finalLine };
      continue;
    }
    if (!cur.hash && typeof cur.line !== 'number') {
      continue;
    }
    if (raw.startsWith('\t')) {
      // 内容行是块的结束标记
      flush();
      cur = {};
      continue;
    }
    const sp = raw.indexOf(' ');
    if (sp === -1) {
      continue;
    }
    const key = raw.slice(0, sp);
    const val = raw.slice(sp + 1);
    switch (key) {
      case 'author':
        cur.author = val;
        break;
      case 'author-mail':
        cur.authorMail = val.replace(/^<|>$/g, '');
        break;
      case 'author-time':
        cur.authorTime = parseInt(val, 10);
        break;
      case 'author-tz':
        cur.authorTz = val;
        break;
      case 'committer':
        cur.committer = val;
        break;
      case 'summary':
        cur.summary = val;
        break;
    }
  }
  flush();
  return map;
}

async function getBlameData(
  doc: vscode.TextDocument
): Promise<{ repo: string; map: Map<number, LineBlame> } | undefined> {
  if (doc.uri.scheme !== 'file') {
    return undefined;
  }
  const repo = await findRepoRoot(doc.uri);
  if (!repo) {
    return undefined;
  }
  try {
    const rel = path.relative(repo, doc.uri.fsPath).replace(/\\/g, '/');
    const args = ['blame', '--line-porcelain'];
    if (cfg<boolean>('ignoreWhitespace', true)) {
      args.push('-w');
    }
    args.push('--', rel);
    const out = await runGit(args, repo);
    return { repo, map: parsePorcelain(out) };
  } catch {
    return undefined;
  }
}

function formatDate(sec: number, fmt: string): string {
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return fmt
    .replace('yyyy', String(d.getFullYear()))
    .replace('MM', pad(d.getMonth() + 1))
    .replace('dd', pad(d.getDate()))
    .replace('HH', pad(d.getHours()))
    .replace('mm', pad(d.getMinutes()))
    .replace('ss', pad(d.getSeconds()));
}

function escapeMd(s: string): string {
  // 先转义 HTML（hover 开启 supportHtml 后 <、> 会被当作标签），再转义 markdown 特殊符号
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_[\]()#]/g, '\\$&');
}

/** 根据邮箱推断头像地址：GitHub noreply 邮箱直接用 GitHub 头像，否则回退 Gravatar */
function avatarUrl(email: string): string | undefined {
  const mail = (email || '').trim().toLowerCase();
  if (!mail.includes('@')) {
    return undefined;
  }
  // 形如 12345+user@users.noreply.github.com 或 user@users.noreply.github.com
  const gh = mail.match(/^(?:(\d+)\+)?([\w.-]+)@users\.noreply\.github\.com$/);
  if (gh) {
    return gh[1]
      ? `https://avatars.githubusercontent.com/u/${gh[1]}?s=40`
      : `https://avatars.githubusercontent.com/${gh[2]}?s=40`;
  }
  const hash = crypto.createHash('md5').update(mail).digest('hex');
  return `https://www.gravatar.com/avatar/${hash}?s=40&d=identicon`;
}

function renderDecorations(editor: vscode.TextEditor, map: Map<number, LineBlame>) {
  const fmt = cfg<string>('decorationFormat', '${author} · ${date} · ${summary}');
  const dateFmt = cfg<string>('dateFormat', 'yyyy-MM-dd');
  const maxSum = cfg<number>('maxSummaryLength', 60);
  // 独特标识：默认在每行注释前加 ⎇（git 分支符号），便于在多个 git 插件中区分本插件效果
  const prefix = cfg<string>('prefix', '⎇ ');
  // 默认仅显示光标（点击）所在行的行内注释；关闭后恢复为逐行全显
  const onlyActive = cfg<boolean>('showOnlyActiveLine', true);
  const decos: vscode.DecorationOptions[] = [];

  const build = (i: number) => {
    const info = map.get(i + 1);
    if (!info) {
      return;
    }
    const dateStr = info.uncommitted ? 'Uncommitted' : formatDate(info.authorTime, dateFmt);
    const summary = info.uncommitted
      ? 'working tree changes'
      : (info.summary || '').replace(/\s+/g, ' ').slice(0, maxSum);
    const author = info.uncommitted ? 'You' : info.author || 'Unknown';
    const text = fmt
      .replace('${author}', author)
      .replace('${date}', dateStr)
      .replace('${summary}', summary);

    const line = editor.document.lineAt(i);
    // 背景已移到 after 内容附件上（只包住 blame 文本），所以装饰区间用整行即可，
    // 不会高亮代码；after 文本始终锚定在行尾。
    decos.push({
      range: line.range,
      renderOptions: { after: { contentText: prefix + text } },
    });
  };

  if (onlyActive) {
    build(editor.selection.active.line);
  } else {
    for (let i = 0; i < editor.document.lineCount; i++) {
      build(i);
    }
  }
  editor.setDecorations(decorationType, decos);
}

async function refresh(editor: vscode.TextEditor) {
  if (!enabled || editor.document.uri.scheme !== 'file') {
    editor.setDecorations(decorationType, []);
    return;
  }
  const data = await getBlameData(editor.document);
  if (!data) {
    editor.setDecorations(decorationType, []);
    blameCache.delete(editor.document.uri.toString());
    return;
  }
  blameCache.set(editor.document.uri.toString(), {
    docVersion: editor.document.version,
    map: data.map,
  });
  if (showInline) {
    renderDecorations(editor, data.map);
  } else {
    editor.setDecorations(decorationType, []);
  }
}

function updateStatusBar() {
  statusBarItem.text = `$(git-commit) Git Hover: ${enabled ? 'On' : 'Off'}`;
  statusBarItem.tooltip = 'Toggle inline git blame (Alt+B)';
  statusBarItem.show();
}

/** 从当前光标位置取出 blame 信息 */
function infoAtCursor(): { hash?: string; file?: string } {
  const ed = vscode.window.activeTextEditor;
  if (!ed) {
    return {};
  }
  const entry = blameCache.get(ed.document.uri.toString());
  const info = entry?.map.get(ed.selection.active.line + 1);
  return { hash: info?.hash, file: ed.document.uri.toString() };
}

/** 创建行内注释的装饰类型。
 * 背景只加在 after 内容附件（行尾的 blame 文本）上，因此只有文本本身带背景小框，
 * 不会高亮整行代码。
 * 重要：VS Code 的 before/after 内容附件（渲染为 inline <span>）仅支持固定一组属性
 * （contentText / border / color / backgroundColor / margin / …），并不支持 borderRadius / padding，
 * 所以“圆角药丸”在纯文本附件上无法实现，背景只能是直角小框。这是 VS Code 平台限制。 */
function createDecorationType(): vscode.TextEditorDecorationType {
  const accent = cfg<string>('accentColor', '');
  // 默认不设置背景色，保持行内注释与编辑器背景一致
  const bg = cfg<string>('inlineBackgroundColor', '');
  const gap = cfg<string>('inlineGap', '20ch');
  const after: vscode.ThemableDecorationAttachmentRenderOptions = {
    margin: `0 0 0 ${gap}`,
    fontStyle: 'italic',
    color: accent ? accent : undefined,
    backgroundColor: bg || undefined,
  };
  return vscode.window.createTextEditorDecorationType({ after });
}

export function activate(context: vscode.ExtensionContext) {
  enabled = cfg<boolean>('enabled', true);
  showInline = cfg<boolean>('showOnOpen', true);

  decorationType = createDecorationType();

  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100
  );
  statusBarItem.command = 'gitHover.toggle';
  updateStatusBar();

  const hoverProvider = vscode.languages.registerHoverProvider(
    { scheme: 'file' },
    {
      async provideHover(document, position) {
        const entry = blameCache.get(document.uri.toString());
        if (!entry) {
          return undefined;
        }
        const info = entry.map.get(position.line + 1);
        if (!info) {
          return undefined;
        }
        const md = new vscode.MarkdownString();
        md.isTrusted = true;
        md.supportHtml = true;
        md.supportThemeIcons = true;

        if (info.uncommitted) {
          md.appendMarkdown(
            '### Uncommitted changes (working tree)\n\nThis line has not been committed to Git yet, so there is no commit to trace.\n'
          );
          return new vscode.Hover(md, document.lineAt(position.line).range);
        }

        // Issue Linking：按项目/全局配置的规则，把提交信息中的 issue 号渲染为可点击链接
        let issueRules: CompiledIssueRule[] = [];
        let repoRoot: string | undefined;
        try {
          repoRoot = await findRepoRoot(document.uri);
          if (repoRoot) {
            issueRules = await getIssueRules(document.uri, repoRoot);
          }
        } catch {
          // 忽略规则获取失败
        }

        const summary = (info.summary || '').replace(/\s+/g, ' ');
        md.appendMarkdown(`### ${linkifyIssues(summary, issueRules)}\n\n`);

        // 元信息行（参考 VS Code 内置 blame hover）：头像 + 提交人 + 提交时间，
        // 合并为一行，不带标题；用 <sub> 渲染成小号字体。
        // 提交人渲染为 mailto 链接：悬停在提交人名字上才显示邮箱，点击可发邮件。
        const avatar = avatarUrl(info.authorMail);
        const avatarMd = avatar ? `![](${avatar}|width=20,height=20) ` : '';
        const authorMd = info.authorMail
          ? `[**${escapeMd(info.author)}**](mailto:${info.authorMail} "${escapeMd(info.authorMail)}")`
          : `**${escapeMd(info.author)}**`;
        md.appendMarkdown(
          `<sub>${avatarMd}${authorMd} · ${formatDate(info.authorTime, 'yyyy-MM-dd HH:mm')} (${
            info.authorTz
          })</sub>\n\n`
        );

        // 完整提交信息（标题+正文）：正文用于附加说明展示，全文用于 issue 扫描
        let fullMessage = '';
        if (repoRoot) {
          try {
            fullMessage = await runGit(
              ['show', '-s', '--format=%B', info.hash],
              repoRoot
            );
          } catch {
            // 忽略提交信息获取失败
          }
        }

        // commit 附加评论信息（提交正文，首行标题之后的内容），小号字体显示
        const body = fullMessage.split('\n').slice(1).join('\n').trim();
        if (body) {
          const bodyMd = body
            .split('\n')
            .map((l) => linkifyIssues(l, issueRules))
            .join('<br>');
          md.appendMarkdown(`<sub>${bodyMd}</sub>\n\n`);
        }

        md.appendMarkdown(`**Commit:** \`${info.hash}\`\n\n`);

        // 关联 Issue：扫描完整提交信息（标题+正文），列出全部可点击的 issue 链接
        if (issueRules.length > 0 && fullMessage) {
          const seen = new Set<string>();
          const links: string[] = [];
          for (const m of findIssueMatches(fullMessage, issueRules)) {
            if (!seen.has(m.url)) {
              seen.add(m.url);
              links.push(`[${escapeMd(m.text)}](${m.url})`);
            }
          }
          if (links.length > 0) {
            md.appendMarkdown(`**Related issues:** ${links.join(' · ')}\n\n`);
          }
        }

        try {
          const repo = repoRoot;
          if (repo) {
            const rel = path
              .relative(repo, document.uri.fsPath)
              .replace(/\\/g, '/');
            // 用 -L 精确追踪当前行在文件中的位置，回退到引入它的那次提交，
            // 直接给出该行的准确变更 diff。旧写法用当前行号去匹配 `git show`
            // 的历史 hunk，而那些 hunk 的 +行号是提交当时的位置，和当前行号
            // 对不上，extractHunk 取不到就会回退到同一提交里别的行的改动。
            const patch = await runGit(
              ['log', '-L', `${position.line + 1},${position.line + 1}:${rel}`,
               '-1', '-p', '--format='],
              repo
            );
            // 只保留 hunk 头(@@)与 +/- 变更内容，去掉 diff --git / index / --- / +++ 等元信息行
            const diffBody = patch
              .split('\n')
              .filter((l) => !/^(diff --git |index |--- |\+\+\+ )/.test(l))
              .join('\n')
              .trim();
            if (diffBody) {
              md.appendMarkdown(
                `**Line diff:**\n\n\`\`\`diff\n${diffBody}\n\`\`\`\n\n`
              );
            }
          }
        } catch {
          // 忽略 diff 获取失败
        }

        const link = encodeURIComponent(
          JSON.stringify({ hash: info.hash, file: document.uri.toString() })
        );
        md.appendMarkdown(
          `[View full commit](command:gitHover.openCommit?${link})`
        );
        // 快捷入口：跳转到 Issue Linking 设置页
        md.appendMarkdown(
          ' · [$(gear) Issue link settings](command:gitHover.openIssueLinkSettings "Open Issue Linking settings")'
        );
        // 独特标识：在 hover 卡片底部标注来源，便于在多个 git 插件中区分
        md.appendMarkdown('\n\n---\n*⎇ Provided by **Git Hover***');
        return new vscode.Hover(md, document.lineAt(position.line).range);
      },
    }
  );

  const toggleCmd = vscode.commands.registerCommand('gitHover.toggle', () => {
    enabled = !enabled;
    updateStatusBar();
    const ed = vscode.window.activeTextEditor;
    if (ed) {
      if (enabled) {
        refresh(ed);
      } else {
        ed.setDecorations(decorationType, []);
      }
    }
  });

  const refreshCmd = vscode.commands.registerCommand('gitHover.refresh', () => {
    const ed = vscode.window.activeTextEditor;
    if (ed) {
      refresh(ed);
    }
  });

  const openCommitCmd = vscode.commands.registerCommand(
    'gitHover.openCommit',
    async (args?: { hash?: string; file?: string }) => {
      let hash = args?.hash;
      let file = args?.file;
      if (!hash || !file) {
        const at = infoAtCursor();
        hash = at.hash;
        file = at.file;
      }
      if (!hash || !file) {
        vscode.window.showWarningMessage(
          'Cannot locate the commit: open a Git-tracked file and place the cursor on the target line.'
        );
        return;
      }
      if (hash === ZERO_HASH) {
        vscode.window.showInformationMessage('This line has not been committed to Git yet.');
        return;
      }
      const fileUri = vscode.Uri.parse(file);
      const repo = await findRepoRoot(fileUri);
      if (!repo) {
        return;
      }
      const rel = path.relative(repo, fileUri.fsPath).replace(/\\/g, '/');
      const content = await runGit(['show', hash, '--', rel], repo);
      const doc = await vscode.workspace.openTextDocument({
        content,
        language: 'diff',
      });
      await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
    }
  );

  const copyHashCmd = vscode.commands.registerCommand(
    'gitHover.copyHash',
    async (args?: { hash?: string; file?: string }) => {
      let hash = args?.hash;
      if (!hash) {
        hash = infoAtCursor().hash;
      }
      if (!hash) {
        vscode.window.showWarningMessage('Cannot locate the commit hash.');
        return;
      }
      await vscode.env.clipboard.writeText(hash);
      vscode.window.showInformationMessage(`Commit hash copied: ${hash.slice(0, 12)}`);
    }
  );

  // 打开设置页并定位到 Issue Linking 相关配置
  const openIssueLinkSettingsCmd = vscode.commands.registerCommand(
    'gitHover.openIssueLinkSettings',
    () =>
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        'gitHover.issueLinking'
      )
  );

  context.subscriptions.push(
    decorationType,
    statusBarItem,
    hoverProvider,
    toggleCmd,
    refreshCmd,
    openCommitCmd,
    copyHashCmd,
    openIssueLinkSettingsCmd,
    vscode.window.onDidChangeActiveTextEditor((e) => {
      if (e) {
        refresh(e);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((d) => {
      const ed = vscode.window.activeTextEditor;
      if (ed && ed.document === d) {
        refresh(ed);
      }
    }),
    // 光标（点击）移动时，仅重渲染当前行注释，不重新拉取 blame
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (!enabled || !showInline) {
        e.textEditor.setDecorations(decorationType, []);
        return;
      }
      const entry = blameCache.get(e.textEditor.document.uri.toString());
      if (entry && entry.docVersion === e.textEditor.document.version) {
        renderDecorations(e.textEditor, entry.map);
      } else {
        refresh(e.textEditor);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('gitHover')) {
        if (e.affectsConfiguration('gitHover.issueLinking')) {
          autoDetectRuleCache.clear();
        }
        // 标识色/背景色/间距变化需要重建装饰类型以生效
        if (
          e.affectsConfiguration('gitHover.accentColor') ||
          e.affectsConfiguration('gitHover.inlineBackgroundColor') ||
          e.affectsConfiguration('gitHover.inlineGap')
        ) {
          decorationType?.dispose();
          decorationType = createDecorationType();
        }
        enabled = cfg<boolean>('enabled', true);
        showInline = cfg<boolean>('showOnOpen', true);
        updateStatusBar();
        const ed = vscode.window.activeTextEditor;
        if (ed) {
          refresh(ed);
        }
      }
    })
  );

  const ed = vscode.window.activeTextEditor;
  if (ed) {
    refresh(ed);
  }
}

export function deactivate() {}
