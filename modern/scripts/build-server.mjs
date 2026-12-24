import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const outDir = new URL('dist/server/', root);
const tscBin = fileURLToPath(new URL('node_modules/typescript/bin/tsc', root));
const tsconfig = fileURLToPath(new URL('tsconfig.server.json', root));

// 清理旧产物，确保不存在已删除模块残留。
await rm(outDir, { recursive: true, force: true });

const compiled = spawnSync(process.execPath, [tscBin, '-p', tsconfig], {
  cwd: fileURLToPath(root),
  stdio: 'inherit',
  windowsHide: true,
});
if (compiled.status !== 0) {
  process.exit(compiled.status ?? 1);
}

// 复制运行时依赖的非 TS 资源（schema.sql 与共享 common 运行时 JS 模块）。
await mkdir(new URL('server/', outDir), { recursive: true });
await copyFile(new URL('server/schema.sql', root), new URL('server/schema.sql', outDir));

const commonOut = new URL('common/', outDir);
await mkdir(commonOut, { recursive: true });
for (const name of ['file-signature.js', 'format.js', 'i18n.js', 'markdown-bytes.js', 'qrcode.js', 'records.js', 'voting.js']) {
  await copyFile(new URL(`common/${name}`, root), new URL(name, commonOut));
}
await cp(new URL('common/legacy-import/', root), new URL('legacy-import/', commonOut), {
  recursive: true,
  filter: (src) => !/\.test\.[cm]?js$|\.d\.ts$|cli\.mjs$|browser\.js$/i.test(src),
});

console.log(`Built server runtime to ${fileURLToPath(outDir)}`);
