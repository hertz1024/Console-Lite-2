import assert from 'node:assert/strict';

export async function checkAdaptiveLayout(page, heading, controls) {
  const sizes = [[390, 844], [800, 600], [1366, 480], [1920, 1080], [3840, 2160]];
  const measurements = [];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    const layout = await page.evaluate(({ heading, controls }) => {
      const font = parseFloat(getComputedStyle(document.querySelector(heading)).fontSize);
      const buttons = Array.from(document.querySelectorAll(controls), (item) => item.getBoundingClientRect());
      return {
        font, width: innerWidth, contentWidth: document.documentElement.scrollWidth,
        fits: buttons.length > 0 && buttons.every(({ left, right, top, bottom }) =>
          left >= -1 && right <= innerWidth + 1 && top >= -1 && bottom <= innerHeight + 1),
      };
    }, { heading, controls });
    assert.equal(layout.width, width);
    assert.ok(layout.contentWidth <= width, `document width at ${width} × ${height}`);
    assert.ok(layout.fits, `controls fit at ${width} × ${height}`);
    measurements.push(layout.font);
  }
  assert.ok(measurements[0] < measurements[1] && measurements[1] < measurements[3] && measurements[3] < measurements[4],
    `heading scales across phone, window, Full HD and 4K: ${measurements.join(', ')}`);
  console.log(`Adaptive layout headings in CSS pixels: ${measurements.join(', ')}`);
}

export async function checkProjectionLayout(page, reading, footer) {
  const original = page.viewportSize();
  for (const [width, height] of [[800, 600], [1920, 1080], [1920, 480], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const fits = await page.evaluate(({ reading, footer }) => {
      const text = document.querySelector(reading).getBoundingClientRect();
      const bar = document.querySelector(footer).getBoundingClientRect();
      return text.width > 0 && text.height > 0 && text.left >= 0 && text.right <= innerWidth
        && text.top >= 0 && text.bottom <= bar.top + 1 && bar.bottom <= innerHeight + 1;
    }, { reading, footer });
    assert.ok(fits, `projection at ${width} × ${height}`);
  }
  if (original) await page.setViewportSize(original);
}

export async function checkNativeResize(application, page, heading) {
  const before = await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize());
  const resize = async (size) => {
    const actual = await application.evaluate(({ BrowserWindow }, [width, height]) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setContentSize(width, height);
      return win.getContentSize();
    }, size);
    await page.waitForFunction(([width, height]) =>
      Math.abs(innerWidth - width) <= 3 && Math.abs(innerHeight - height) <= 3, actual);
    return page.locator(heading).evaluate((element) => parseFloat(getComputedStyle(element).fontSize));
  };
  try {
    const compact = await resize([600, 430]);
    const expanded = await resize([960, 680]);
    assert.ok(expanded > compact, `native window heading scales from ${compact} to ${expanded}`);
  } finally {
    await resize(before);
  }
}
