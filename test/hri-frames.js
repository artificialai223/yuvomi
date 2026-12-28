/**
 * Synthetic HRI reference frames for the pantry-scan tests (port of the
 * probe's frame generator): a 1920x1080 frame with the EAN-13 bars for the
 * ground-truth code 5060342470515 and its 13 HRI digits in a 5x7 font -
 * digit 1 left of the guard bars, digits 2..13 centred on the 12 slot
 * positions (mod 6.5+7(k-1) / 53.5+7(k-7)).
 *
 * Two geometries: the base frame is the control that passed the probe's
 * 12/12 synthetic gate; the drift frame a second scale/offset so the tests
 * also exercise window-drift tolerance. Returned as { width, height, data }
 * with RGBA (stride 4) - the shape planeOf() reads, like ImageData.
 */

const W = 1920;
const H = 1080;
const FONT = {
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};
// GT 5060342470515: parity for first digit 5 = LGGLLG over digits 2..7
// (0,6,0,3,4,2 -> L,G,G,L,L,G); digits 8..13 (4,7,0,5,1,5) all R codes.
const LEFT = ['0001101', '0000101', '0100111', '0111101', '0100011', '0010011'];
const RIGHT = ['1011100', '1000100', '1110010', '1001110', '1100110', '1001110'];
const PATTERN = '101' + LEFT.join('') + '01010' + RIGHT.join('') + '101';
const DIGITS = '5060342470515';

/** The ground truth both reference frames are drawn for. */
export const HRI_GT = DIGITS;

function makeFrame(ox, oy, s, modw, barY0, barY1, digY, scale, dx) {
  const data = new Uint8ClampedArray(W * H * 4).fill(255);
  const set = (x, y, v) => {
    if (x < 0 || x >= W || y < 0 || y >= H) return;
    const i = (y * W + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = v;
  };
  for (let m = 0; m < 95; m += 1) {
    if (PATTERN[m] === '1') {
      const x0 = ox + Math.round(s + m * modw);
      const x1 = ox + Math.round(s + (m + 1) * modw);
      for (let x = x0; x < x1; x += 1)
        for (let y = oy + barY0; y <= oy + barY1; y += 1) set(x, y, 20);
    }
  }
  const slotMod = (k) => (k <= 6 ? 6.5 + 7 * (k - 1) : 53.5 + 7 * (k - 7));
  const drawDigit = (d, cx, cy) => {
    const rows = FONT[d];
    const left = cx - Math.floor((5 * scale) / 2);
    for (let ry = 0; ry < 7; ry += 1)
      for (let rx = 0; rx < 5; rx += 1)
        if (rows[ry][rx] === '1')
          for (let dy = 0; dy < scale; dy += 1)
            for (let ddx = 0; ddx < scale; ddx += 1) set(left + rx * scale + ddx, cy + ry * scale + dy, 20);
  };
  drawDigit(DIGITS[0], ox + Math.round(s - 1 * modw) + dx, oy + digY);
  for (let k = 1; k <= 12; k += 1)
    drawDigit(DIGITS[k], ox + Math.round(s + slotMod(k) * modw) + dx, oy + digY);
  return { width: W, height: H, data };
}

/** The base control geometry (the probe gate's frame 4). */
export function hriFrame() {
  return makeFrame(280, 390, 20, 8.0, 60, 180, 280, 4, 0);
}

/** The drift geometry (the probe gate's frame 5): different scale and offset. */
export function hriFrameDrift() {
  return makeFrame(500, 370, 15, 7.5, 50, 160, 270, 4, 2);
}