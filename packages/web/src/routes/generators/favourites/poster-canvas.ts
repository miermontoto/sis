import { tryLoadImage } from '$lib/canvas-export';
import type { LibraryItem } from '$lib/utils/library-items';

// póster del generador Favourites: el nº 1 en grande y el resto en rejilla, con ancho
// fijo (el de una story) y el alto que pida la lista. Paleta oscura como el resto de
// generators: los png son imágenes para compartir y no siguen el tema de la app
const CANVAS_BG = '#080a0c';
const CANVAS_THUMB = '#22282b';
const CANVAS_TEXT = '#e0e8e8';
const CANVAS_MUTED = '#6a7a7a';
const CANVAS_DIM = '#555';
const CANVAS_ACCENT = '#1db954';
const CANVAS_LINE = '#1c2124';

const WIDTH = 1080;
const PAD = 56;
const CONTENT_W = WIDTH - PAD * 2;
const COVER_RADIUS = 4;
// cabecera: etiqueta, título y subtítulo apilados
const LABEL_H = 30;
const TITLE_H = 86;
const SUBTITLE_H = 34;
const SECTION_GAP = 44;
// nº 1: carátula a la izquierda y su texto centrado contra ella
const HERO = 420;
const HERO_GAP = 40;
const HERO_NAME_LINES = 3;
const HERO_SUB_LINES = 2;
// rejilla del resto: la celda nunca pasa del tamaño del nº 1
const GRID_GAP = 22;
const GRID_ROW_GAP = 30;
const CAPTION_GAP = 10;
const NAME_FONT_MIN = 15;
const NAME_FONT_MAX = 24;
const NAME_FONT_RATIO = 0.08;
const SUB_FONT_DELTA = 4;
const LINE_RATIO = 1.3;
const FOOTER_H = 60;

export interface PosterSpec {
  /** etiqueta en acento sobre el título ("Favourite albums") */
  label: string;
  /** el periodo ("2019", "March 2019", "2010s") */
  title: string;
  /** cómo se lee el periodo y de quién es la lista */
  subtitle: string;
  footer: string;
  items: LibraryItem[];
  /** cifra ya formateada con la métrica elegida */
  figure: (item: LibraryItem) => string;
}

export interface PosterResult {
  canvas: HTMLCanvasElement;
  cssWidth: number;
  cssHeight: number;
}

// columnas de la rejilla según cuántos quedan tras el nº 1: filas lo más llenas posible
// (9 → 3×3, 19 → 5 columnas) y nunca menos de tres, que la celda no supere al nº 1
function gridCols(n: number): number {
  if (n === 4) return 4;
  if (n <= 9) return 3;
  if (n <= 16) return 4;
  if (n <= 25) return 5;
  return 6;
}

class PosterPainter {
  constructor(private ctx: CanvasRenderingContext2D, private images: Map<string, HTMLImageElement | null>) {}

  text(text: string, x: number, y: number, font: string, color: string, align: CanvasTextAlign = 'left') {
    const { ctx } = this;
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(text, x, y);
  }

  fit(text: string, maxW: number): string {
    const { ctx } = this;
    if (ctx.measureText(text).width <= maxW) return text;
    let txt = text;
    while (txt.length > 1 && ctx.measureText(`${txt}…`).width > maxW) txt = txt.slice(0, -1);
    return `${txt}…`;
  }

  // reparte por palabras en `maxLines` líneas como mucho; la última se recorta con puntos
  wrap(text: string, font: string, maxW: number, maxLines: number): string[] {
    this.ctx.font = font;
    const lines: string[] = [];
    let line = '';
    for (const word of text.split(/\s+/)) {
      const candidate = line ? `${line} ${word}` : word;
      if (!line || this.ctx.measureText(candidate).width <= maxW) { line = candidate; continue; }
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    }
    if (lines.length < maxLines) lines.push(line);
    else lines[maxLines - 1] = `${lines[maxLines - 1]} ${line}`;
    return lines.slice(0, maxLines).map((l) => this.fit(l, maxW));
  }

  // carátula recortada al cuadrado (las fotos de artista no lo son) y redonda para artistas
  cover(item: LibraryItem, x: number, y: number, size: number) {
    const { ctx } = this;
    const img = item.imageUrl ? this.images.get(item.imageUrl) : null;
    ctx.save();
    ctx.beginPath();
    if (item.kind === 'artist') ctx.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
    else ctx.roundRect(x, y, size, size, COVER_RADIUS);
    ctx.clip();
    if (img) {
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, x, y, size, size);
    } else {
      ctx.fillStyle = CANVAS_THUMB;
      ctx.fillRect(x, y, size, size);
      ctx.textBaseline = 'middle';
      this.text(item.name.charAt(0).toUpperCase(), x + size / 2, y + size / 2, `bold ${Math.round(size / 3)}px sans-serif`, CANVAS_MUTED, 'center');
    }
    ctx.restore();
  }

  // nº 1: carátula grande y, a su derecha, puesto, nombre, subtítulo y cifra centrados en vertical
  hero(item: LibraryItem, figure: string, y: number) {
    const textX = PAD + HERO + HERO_GAP;
    const textW = WIDTH - PAD - textX;
    const nameFont = 'bold 46px sans-serif';
    const subFont = '24px sans-serif';
    const name = this.wrap(item.name, nameFont, textW, HERO_NAME_LINES);
    const sub = item.subtitle ? this.wrap(item.subtitle, subFont, textW, HERO_SUB_LINES) : [];
    const rankH = 44;
    const nameLine = 56;
    const subLine = 32;
    const figureH = 40;
    const blockH = rankH + name.length * nameLine + sub.length * subLine + figureH;

    this.cover(item, PAD, y, HERO);
    this.ctx.textBaseline = 'top';
    let ty = y + Math.max(0, (HERO - blockH) / 2);
    this.text('#1', textX, ty, 'bold 30px monospace', CANVAS_ACCENT);
    ty += rankH;
    name.forEach((l) => { this.text(l, textX, ty, nameFont, CANVAS_TEXT); ty += nameLine; });
    sub.forEach((l) => { this.text(l, textX, ty, subFont, CANVAS_MUTED); ty += subLine; });
    this.text(figure, textX, ty + 10, '20px monospace', CANVAS_MUTED);
  }

  // celda de la rejilla: carátula y debajo "#k nombre" y el subtítulo
  cell(item: LibraryItem, rank: number, x: number, y: number, size: number, nameSize: number) {
    this.cover(item, x, y, size);
    const { ctx } = this;
    ctx.textBaseline = 'top';
    const lead = `#${rank}`;
    const leadFont = `bold ${nameSize}px monospace`;
    const nameFont = `600 ${nameSize}px sans-serif`;
    const capY = y + size + CAPTION_GAP;
    this.text(lead, x, capY, leadFont, CANVAS_ACCENT);
    const nameX = x + ctx.measureText(lead).width + nameSize * 0.4;
    ctx.font = nameFont;
    this.text(this.fit(item.name, x + size - nameX), nameX, capY, nameFont, CANVAS_TEXT);
    if (!item.subtitle) return;
    const subFont = `${nameSize - SUB_FONT_DELTA}px sans-serif`;
    ctx.font = subFont;
    this.text(this.fit(item.subtitle, size), x, capY + nameSize * LINE_RATIO, subFont, CANVAS_MUTED);
  }
}

export async function renderPoster(spec: PosterSpec, scale: number): Promise<PosterResult | null> {
  const [first, ...rest] = spec.items;
  const cols = gridCols(rest.length);
  const cell = (CONTENT_W - (cols - 1) * GRID_GAP) / cols;
  const nameSize = Math.round(Math.min(NAME_FONT_MAX, Math.max(NAME_FONT_MIN, cell * NAME_FONT_RATIO)));
  const captionH = CAPTION_GAP + (nameSize + (nameSize - SUB_FONT_DELTA)) * LINE_RATIO;
  const rows = Math.ceil(rest.length / cols);
  const headerH = LABEL_H + TITLE_H + SUBTITLE_H;
  const heroH = first ? HERO + SECTION_GAP : 0;
  const gridH = rows > 0 ? rows * (cell + captionH) + (rows - 1) * GRID_ROW_GAP + SECTION_GAP : 0;
  const height = PAD + headerH + SECTION_GAP + heroH + gridH + FOOTER_H + PAD;

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(WIDTH * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  // unidades lógicas sobre un buffer escalado: si no, en HiDPI el texto sale dentado
  ctx.scale(scale, scale);
  ctx.fillStyle = CANVAS_BG;
  ctx.fillRect(0, 0, WIDTH, height);

  const urls = [...new Set(spec.items.map((i) => i.imageUrl).filter((u): u is string => !!u))];
  const loaded = await Promise.all(urls.map((u) => tryLoadImage(u)));
  const painter = new PosterPainter(ctx, new Map(urls.map((u, i) => [u, loaded[i]])));

  ctx.textBaseline = 'top';
  let y = PAD;
  painter.text(spec.label.toUpperCase(), PAD, y, 'bold 18px monospace', CANVAS_ACCENT);
  y += LABEL_H;
  ctx.font = 'bold 72px sans-serif';
  painter.text(painter.fit(spec.title, CONTENT_W), PAD, y, 'bold 72px sans-serif', CANVAS_TEXT);
  y += TITLE_H;
  ctx.font = '22px sans-serif';
  painter.text(painter.fit(spec.subtitle, CONTENT_W), PAD, y, '22px sans-serif', CANVAS_MUTED);
  y += SUBTITLE_H + SECTION_GAP;

  if (first) {
    painter.hero(first, spec.figure(first), y);
    y += heroH;
  }
  rest.forEach((item, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    painter.cell(item, i + 2, PAD + col * (cell + GRID_GAP), y + row * (cell + captionH + GRID_ROW_GAP), cell, nameSize);
  });

  // pie: filete, recuento a la izquierda y la firma a la derecha
  const footerTop = height - PAD - FOOTER_H;
  ctx.fillStyle = CANVAS_LINE;
  ctx.fillRect(PAD, footerTop, CONTENT_W, 1);
  ctx.textBaseline = 'middle';
  const footerY = footerTop + FOOTER_H / 2;
  painter.text(spec.footer, PAD, footerY, '600 16px sans-serif', CANVAS_MUTED);
  painter.text('sis', WIDTH - PAD, footerY, '600 16px sans-serif', CANVAS_DIM, 'right');

  return { canvas, cssWidth: WIDTH, cssHeight: height };
}
