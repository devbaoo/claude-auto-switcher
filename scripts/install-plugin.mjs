#!/usr/bin/env node
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ID = 'claude-auto-switcher';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const uninstall = args.has('--uninstall');
// Antigravity's Windows plugin loader skips directory junctions/reparse points,
// so default to copying on Windows unless --link is passed explicitly.
const copyMode = args.has('--copy') || (process.platform === 'win32' && !args.has('--link'));

function resolveConfigDir() {
  if (process.env.GEMINI_CONFIG_DIR) return path.resolve(process.env.GEMINI_CONFIG_DIR);
  const home = process.env.HOME || process.env.USERPROFILE || os.homedir();
  return path.join(home, '.gemini', 'config');
}

function atomicWriteJson(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function readConfig(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${file} must contain a JSON object.`);
    }
    return parsed;
  } catch (err) {
    if (err && err.code === 'ENOENT') return {};
    throw err;
  }
}

function copyDirSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

const configDir = resolveConfigDir();
const pluginsDir = path.join(configDir, 'plugins');
const pluginDest = path.join(pluginsDir, PLUGIN_ID);
const configPath = path.join(configDir, 'config.json');

const prefix = dryRun ? '[dry-run] ' : '';

if (uninstall) {
  const exists = fs.existsSync(pluginDest) || fs.lstatSync(pluginDest, { throwIfNoEntry: false });
  if (exists) {
    console.log(`${prefix}Remove plugin path: ${pluginDest}`);
    if (!dryRun) fs.rmSync(pluginDest, { recursive: true, force: true });
  } else {
    console.log(`${prefix}Plugin path already absent: ${pluginDest}`);
  }

  const cfg = readConfig(configPath);
  if (cfg.plugins && typeof cfg.plugins === 'object' && PLUGIN_ID in cfg.plugins) {
    console.log(`${prefix}Disable/remove "${PLUGIN_ID}" from ${configPath}`);
    if (!dryRun) {
      delete cfg.plugins[PLUGIN_ID];
      atomicWriteJson(configPath, cfg);
    }
  } else {
    console.log(`${prefix}No "${PLUGIN_ID}" entry in ${configPath}`);
  }
  console.log(`${prefix}Uninstall complete.`);
  process.exit(0);
}

// Install / link
const compiledEntry = path.join(repoRoot, 'out', 'mcp.js');
if (!fs.existsSync(compiledEntry)) {
  console.warn(`Warning: ${compiledEntry} not found. Run "npm run compile" before starting Antigravity.`);
}

let currentTarget = null;
let existingStat = null;
try {
  existingStat = fs.lstatSync(pluginDest);
  if (existingStat.isSymbolicLink()) {
    currentTarget = path.resolve(path.dirname(pluginDest), fs.readlinkSync(pluginDest));
  }
} catch {
  existingStat = null;
}

if (copyMode) {
  console.log(`${prefix}Copy plugin files ${repoRoot} -> ${pluginDest}`);
  if (!dryRun) {
    if (existingStat && existingStat.isSymbolicLink()) {
      fs.rmSync(pluginDest, { recursive: true, force: true });
    } else if (existingStat) {
      try {
        fs.rmSync(pluginDest, { recursive: true, force: true });
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY')) {
          console.log(`Target directory is in use (${err.code}); updating files in place.`);
        } else {
          throw err;
        }
      }
    }
    copyDirSync(repoRoot, pluginDest);
  }
} else if (currentTarget && currentTarget.toLowerCase() === repoRoot.toLowerCase()) {
  console.log(`${prefix}Plugin link already up to date: ${pluginDest} -> ${repoRoot}`);
} else {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  console.log(`${prefix}Link plugin (${linkType}): ${pluginDest} -> ${repoRoot}`);
  if (!dryRun) {
    fs.mkdirSync(pluginsDir, { recursive: true });
    if (existingStat) {
      fs.rmSync(pluginDest, { recursive: true, force: true });
    }
    try {
      fs.symlinkSync(repoRoot, pluginDest, linkType);
    } catch (err) {
      console.warn(`Symlink failed (${err.message}); falling back to directory copy.`);
      copyDirSync(repoRoot, pluginDest);
    }
  }
}

const cfg = readConfig(configPath);
if (!cfg.plugins || typeof cfg.plugins !== 'object' || Array.isArray(cfg.plugins)) {
  cfg.plugins = {};
}
const prevEntry = cfg.plugins[PLUGIN_ID];
const alreadyEnabled = prevEntry && typeof prevEntry === 'object' && prevEntry.enabled === true;
if (alreadyEnabled) {
  console.log(`${prefix}Plugin already enabled in ${configPath}`);
} else {
  console.log(`${prefix}Enable "${PLUGIN_ID}" in ${configPath}`);
  if (!dryRun) {
    cfg.plugins[PLUGIN_ID] = { ...(prevEntry && typeof prevEntry === 'object' ? prevEntry : {}), enabled: true };
    atomicWriteJson(configPath, cfg);
  }
}

console.log(`${prefix}Install complete. Restart or reload Antigravity to activate Claude Accounts & MCP tools.`);
