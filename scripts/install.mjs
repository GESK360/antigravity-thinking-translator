import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const TARGET_DIR = join(homedir(), '.gemini', 'config', 'plugins', 'thought-cn');
const DATA_DIR = join(homedir(), '.gemini', 'config', 'thought-cn-data');

const INCLUDE_ENTRIES = [
  'plugin.json',
  'hooks.json',
  'README.md',
  'assets',
  'lib',
  'hooks',
  'sidecars',
];

function uninstall({ purgeData = false } = {}) {
  if (existsSync(TARGET_DIR)) {
    rmSync(TARGET_DIR, { recursive: true, force: true });
    console.log(`已卸载插件目录: ${TARGET_DIR}`);
  } else {
    console.log(`未检测到已安装的插件目录: ${TARGET_DIR}`);
  }

  if (purgeData && existsSync(DATA_DIR)) {
    rmSync(DATA_DIR, { recursive: true, force: true });
    console.log(`已清理配置与缓存目录: ${DATA_DIR}`);
  }
}

function install() {
  mkdirSync(TARGET_DIR, { recursive: true });

  for (const entry of INCLUDE_ENTRIES) {
    const src = join(REPO_ROOT, entry);
    const dst = join(TARGET_DIR, entry);
    if (!existsSync(src)) {
      throw new Error(`缺少必需文件或目录: ${src}`);
    }
    cpSync(src, dst, { recursive: true, force: true });
  }

  console.log(`已安装思维链中文翻译插件到: ${TARGET_DIR}`);
  console.log(`数据与配置持久化目录: ${DATA_DIR}`);
}

const args = new Set(process.argv.slice(2));
if (args.has('--uninstall')) {
  uninstall({ purgeData: args.has('--purge-data') });
} else {
  install();
}
