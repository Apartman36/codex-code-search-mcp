import { basename, extname } from 'node:path';

const EXTENSIONS: Readonly<Record<string, string>> = {
  '.bash': 'bash',
  '.c': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cs': 'csharp',
  '.css': 'css',
  '.go': 'go',
  '.h': 'c',
  '.hpp': 'cpp',
  '.htm': 'html',
  '.html': 'html',
  '.ini': 'ini',
  '.java': 'java',
  '.js': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.jsx': 'javascript',
  '.md': 'markdown',
  '.mdx': 'markdown',
  '.mjs': 'javascript',
  '.php': 'php',
  '.ps1': 'powershell',
  '.py': 'python',
  '.rb': 'ruby',
  '.rs': 'rust',
  '.sh': 'bash',
  '.sql': 'sql',
  '.toml': 'toml',
  '.ts': 'typescript',
  '.tsx': 'tsx',
  '.txt': 'text',
  '.xml': 'xml',
  '.yaml': 'yaml',
  '.yml': 'yaml'
};

export function detectLanguage(path: string): string {
  const filename = basename(path).toLowerCase();
  if (filename === 'dockerfile') return 'dockerfile';
  if (filename === 'makefile') return 'makefile';
  return EXTENSIONS[extname(filename)] ?? 'text';
}

export function isTestPath(relativePath: string): boolean {
  const key = relativePath.replaceAll('\\', '/').toLowerCase();
  return (
    /(^|\/)(?:__tests__|tests?|spec)(?:\/|$)/u.test(key) ||
    /(?:\.test|\.spec|_test)\.[^.]+$/u.test(key)
  );
}
