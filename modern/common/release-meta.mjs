const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * 校验字符串是否符合项目支持的 SemVer 版本格式（允许预发布后缀，不含构建元数据）。
 * @param {unknown} value
 * @returns {value is string}
 */
export function isValidSemver(value) {
  return typeof value === 'string' && SEMVER_RE.test(value);
}

/**
 * 判断版本是否为预发布版本（如 2.0.0-rc.1、2.0.0-beta.1）。
 * @param {string} version
 * @returns {boolean}
 */
export function isPrereleaseVersion(version) {
  if (!isValidSemver(version)) {
    throw new Error(`Invalid semantic version: ${version}`);
  }
  return version.includes('-');
}

/**
 * 将 SemVer 版本号转换为 Windows 资源信息（VIProductVersion）所需的四段纯数字格式 X.Y.Z.W。
 * 预发布版会取末段纯数字作为第四段（例如 2.0.0-rc.1 -> 2.0.0.1），正式版第四段为 0。
 * @param {string} version
 * @returns {string}
 */
export function semverToWindowsVersion(version) {
  if (!isValidSemver(version)) {
    throw new Error(`Invalid semantic version: ${version}`);
  }
  const match = SEMVER_RE.exec(version);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ?? '';
  let revision = 0;
  if (prerelease) {
    const parts = prerelease.split('.');
    const tail = parts[parts.length - 1];
    if (/^\d+$/.test(tail)) {
      revision = Number(tail);
    }
  }
  for (const part of [major, minor, patch, revision]) {
    if (!Number.isInteger(part) || part < 0 || part > 65535) {
      throw new Error(`Version component out of Windows VIProductVersion range (0-65535): ${version}`);
    }
  }
  return `${major}.${minor}.${patch}.${revision}`;
}

/**
 * 断言 modern、本地桌面版与云端桌面版三份清单版本号完全一致，并可选校验 Git Tag。
 * @param {{ modern: unknown, desktop: unknown, cloudDesktop: unknown }} versions
 * @param {string} [tag]
 * @returns {{ version: string, prerelease: boolean, windowsVersion: string }}
 */
export function assertUnifiedVersions(versions, tag) {
  const entries = [
    ['modern/package.json', versions?.modern],
    ['modern/desktop/package.json', versions?.desktop],
    ['modern/cloud-desktop/package.json', versions?.cloudDesktop],
  ];
  for (const [label, value] of entries) {
    if (!isValidSemver(value)) {
      throw new Error(`${label} has invalid version: ${String(value)}`);
    }
  }
  const version = /** @type {string} */ (versions.modern);
  if (versions.desktop !== version || versions.cloudDesktop !== version) {
    throw new Error(
      `Version mismatch across manifests: modern=${versions.modern}, desktop=${versions.desktop}, cloudDesktop=${versions.cloudDesktop}`,
    );
  }
  if (tag !== undefined && tag !== '') {
    const trimmed = String(tag).trim();
    if (!trimmed.startsWith('v') || trimmed.slice(1) !== version) {
      throw new Error(`Release tag "${trimmed}" does not match package version "v${version}".`);
    }
  }
  return {
    version,
    prerelease: isPrereleaseVersion(version),
    windowsVersion: semverToWindowsVersion(version),
  };
}

/**
 * 返回一次全平台 GitHub Release 必须产出的全部 13 个交付文件名。
 * @param {string} version
 * @returns {string[]}
 */
export function expectedReleaseFiles(version) {
  if (!isValidSemver(version)) {
    throw new Error(`Invalid semantic version: ${version}`);
  }
  return [
    `Console-Lite-${version}-win32-x64-setup.exe`,
    `Console-Lite-${version}-win32-x64.zip`,
    `Console-Lite-${version}-darwin-arm64.dmg`,
    `Console-Lite-${version}-darwin-arm64.zip`,
    `Console-Lite-${version}-darwin-x64.dmg`,
    `Console-Lite-${version}-darwin-x64.zip`,
    `Console-Lite-Cloud-${version}-win32-x64-setup.exe`,
    `Console-Lite-Cloud-${version}-win32-x64.zip`,
    `Console-Lite-Cloud-${version}-darwin-arm64.dmg`,
    `Console-Lite-Cloud-${version}-darwin-arm64.zip`,
    `Console-Lite-Cloud-${version}-darwin-x64.dmg`,
    `Console-Lite-Cloud-${version}-darwin-x64.zip`,
    'Console-Lite-Local.html',
  ];
}

/**
 * 生成 GitHub Release 简体中文发布说明，包含产物矩阵、首次打开绕过拦截指引与 SHA-256 校验方法。
 * @param {string} version
 * @returns {string}
 */
export function formatReleaseNotes(version) {
  const prerelease = isPrereleaseVersion(version);
  const badge = prerelease
    ? '> **预发布候选版（Pre-release）**：用于真实会场与三平台安装链路验证，欢迎反馈问题。'
    : '> **正式发布版**：已完成全量自动化测试与生产安全熔丝加固。';

  return [
    `# Console Lite v${version}`,
    '',
    badge,
    '',
    '## 下载说明',
    '',
    '| 版本形态 | 适用场景 | Windows (x64) | macOS (Apple Silicon) | macOS (Intel) |',
    '| --- | --- | --- | --- | --- |',
    `| **本地桌面版（Console Lite）** | 单机线下主持、保存 \`.clmeeting\` 会议文件、扩展屏独立投影与离线 PDF/图片/Markdown 放映 | \`Console-Lite-${version}-win32-x64-setup.exe\`（安装包，支持 \`.clmeeting\` 双击关联）或 \`.zip\` 便携版 | \`Console-Lite-${version}-darwin-arm64.dmg\` 或 \`.zip\` | \`Console-Lite-${version}-darwin-x64.dmg\` 或 \`.zip\` |`,
    `| **云端联机版（Console Lite Cloud）** | 连接云端服务进行多设备协作、代表席位电子表决与实时大屏联动 | \`Console-Lite-Cloud-${version}-win32-x64-setup.exe\` 或 \`.zip\` 便携版 | \`Console-Lite-Cloud-${version}-darwin-arm64.dmg\` 或 \`.zip\` | \`Console-Lite-Cloud-${version}-darwin-x64.dmg\` 或 \`.zip\` |`,
    '| **便携单文件离线版** | 免安装双击即用的浏览器离线会议演示（仅需现代浏览器） | `Console-Lite-Local.html`（跨平台单文件） | 同左 | 同左 |',
    '',
    '## 首次打开说明（未商业签名版本）',
    '',
    '当前版本暂未接入商业代码签名证书与 Apple 公证，首次安装或启动时可能出现系统安全提示：',
    '',
    '- **Windows（SmartScreen 提示）**：双击安装程序或运行程序时，若出现「Windows 已保护你的电脑」，点击**「更多信息」→「仍要运行」**即可。安装程序默认安装到当前用户目录（无需管理员权限）。',
    '- **macOS（Gatekeeper 提示）**：将应用从 `.dmg` 拖入「应用程序」后，若提示“已损坏”或“无法验证开发者”，可执行以下任一操作：',
    '  1. 在「系统设置 → 隐私与安全性」底部点击**「仍要打开」**；',
    '  2. 或在终端执行（按实际应用名二选一）：',
    '     ```bash',
    '     xattr -dr com.apple.quarantine "/Applications/Console Lite.app"',
    '     xattr -dr com.apple.quarantine "/Applications/Console Lite Cloud.app"',
    '     ```',
    '',
    '## 文件完整性校验',
    '',
    '所有发布产物均附带 `SHA256SUMS.txt` 校验清单：',
    '',
    '- **Windows PowerShell**：`Get-FileHash <文件名> -Algorithm SHA256` 并对照 `SHA256SUMS.txt`',
    '- **macOS / Linux**：`shasum -a 256 -c SHA256SUMS.txt --ignore-missing`',
    '',
  ].join('\n');
}
