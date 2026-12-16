/**
 * Local QR rendering for the otpauth:// URI.
 *
 * The TOTP secret must never be handed to an online QR service, so the code is
 * drawn in the browser with the vendored qrcode-generator library.
 *
 * The SVG is built through the DOM API with presentation attributes only
 * (no `style=` attributes), which keeps it compatible with the site's strict
 * Content-Security-Policy.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';
const QUIET_ZONE = 4; // modules of white border

export function renderQr(container, text) {
  const factory = window.qrcode;
  if (typeof factory !== 'function') {
    container.replaceChildren(textNode('二维码组件未加载，请复制下方明文密钥。'));
    return false;
  }
  try {
    // UTF-8 safe byte mode (the otpauth URI itself is ASCII, but stay correct).
    if (factory.stringToBytesFuncs && factory.stringToBytesFuncs['UTF-8']) {
      factory.stringToBytes = factory.stringToBytesFuncs['UTF-8'];
    }
    const qr = factory(0, 'M'); // auto type number, EC level M
    qr.addData(String(text));
    qr.make();

    const count = qr.getModuleCount();
    const size = count + QUIET_ZONE * 2;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    svg.setAttribute('class', 'qr-svg');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'TOTP 密钥二维码');

    // White ground with rounded corners matching the box around it, so
    // no square white edge shows inside the rounded frame.
    const bg = document.createElementNS(SVG_NS, 'rect');
    bg.setAttribute('x', '0');
    bg.setAttribute('y', '0');
    bg.setAttribute('width', String(size));
    bg.setAttribute('height', String(size));
    bg.setAttribute('rx', String(size * 0.055));
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);

    // Rounded modules: a corner is rounded only where the neighbouring
    // modules are light, so runs of dark modules flow into smooth blobs
    // (finder patterns included) while staying perfectly scannable.
    const dark = (r, c) => r >= 0 && r < count && c >= 0 && c < count && qr.isDark(r, c);
    const R = 0.5;
    let d = '';
    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (!dark(row, col)) continue;
        const x = col + QUIET_ZONE;
        const y = row + QUIET_ZONE;
        const tl = !dark(row - 1, col) && !dark(row, col - 1) ? R : 0;
        const tr = !dark(row - 1, col) && !dark(row, col + 1) ? R : 0;
        const br = !dark(row + 1, col) && !dark(row, col + 1) ? R : 0;
        const bl = !dark(row + 1, col) && !dark(row, col - 1) ? R : 0;
        d +=
          `M${x + tl} ${y}` +
          `L${x + 1 - tr} ${y}` +
          (tr ? `Q${x + 1} ${y} ${x + 1} ${y + tr}` : '') +
          `L${x + 1} ${y + 1 - br}` +
          (br ? `Q${x + 1} ${y + 1} ${x + 1 - br} ${y + 1}` : '') +
          `L${x + bl} ${y + 1}` +
          (bl ? `Q${x} ${y + 1} ${x} ${y + 1 - bl}` : '') +
          `L${x} ${y + tl}` +
          (tl ? `Q${x} ${y} ${x + tl} ${y}` : '') +
          'Z';
      }
    }
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', '#1d1d1f');
    svg.appendChild(path);

    container.replaceChildren(svg);
    return true;
  } catch {
    container.replaceChildren(textNode('二维码生成失败，请复制下方明文密钥。'));
    return false;
  }
}

function textNode(text) {
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = text;
  return p;
}

export async function copyText(value) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(value);
    return true;
  }
  const ta = document.createElement('textarea');
  ta.value = value;
  ta.setAttribute('readonly', 'readonly');
  ta.className = 'clipboard-helper';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}
