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
    svg.setAttribute('shape-rendering', 'crispEdges');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'TOTP 密钥二维码');

    const bg = document.createElementNS(SVG_NS, 'rect');
    bg.setAttribute('x', '0');
    bg.setAttribute('y', '0');
    bg.setAttribute('width', String(size));
    bg.setAttribute('height', String(size));
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);

    for (let row = 0; row < count; row += 1) {
      for (let col = 0; col < count; col += 1) {
        if (!qr.isDark(row, col)) continue;
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', String(col + QUIET_ZONE));
        rect.setAttribute('y', String(row + QUIET_ZONE));
        rect.setAttribute('width', '1');
        rect.setAttribute('height', '1');
        rect.setAttribute('fill', '#000000');
        svg.appendChild(rect);
      }
    }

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
