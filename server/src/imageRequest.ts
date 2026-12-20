import Busboy from 'busboy';
import type { Request } from 'express';

/** Convert the public image form into the upstream generation or edit contract. */
export async function prepareImageRequest(req: Request): Promise<'generations' | 'edits'> {
  const raw = (req as Request & { rawBody?: Buffer }).rawBody;
  if (!raw) throw new Error('Missing multipart body');
  const fields: Record<string, string> = Object.create(null);
  const images: { data: Buffer; filename: string; mimeType: string }[] = [];
  await new Promise<void>((resolve, reject) => {
    let invalid = false;
    const parser = Busboy({ headers: req.headers, limits: { files: 16, fields: 64, fileSize: 25 * 1024 * 1024 } });
    parser.on('field', (name, value, info) => {
      if (name === 'image' || Object.hasOwn(fields, name) || info.valueTruncated || info.nameTruncated) invalid = true;
      else fields[name] = value;
    });
    parser.on('file', (name, stream, info) => {
      if (name !== 'image' || !info.mimeType.startsWith('image/')) invalid = true;
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('limit', () => { invalid = true; });
      stream.on('error', reject);
      stream.on('end', () => { images.push({ data: Buffer.concat(chunks), filename: info.filename || 'image', mimeType: info.mimeType }); });
    });
    parser.on('filesLimit', () => { invalid = true; });
    parser.on('fieldsLimit', () => { invalid = true; });
    parser.on('partsLimit', () => { invalid = true; });
    parser.on('error', reject);
    parser.on('close', () => invalid ? reject(new Error('Invalid multipart fields')) : resolve());
    parser.end(raw);
  });
  if (!images.length) {
    const body: Record<string, unknown> = { ...fields };
    for (const key of ['n', 'output_compression'] as const) {
      if (fields[key] !== undefined && fields[key] !== '') {
        const value = Number(fields[key]);
        if (!Number.isFinite(value)) throw new Error('Invalid numeric field');
        body[key] = value;
      }
    }
    req.body = body;
    return 'generations';
  }
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  for (const image of images) form.append(images.length === 1 ? 'image' : 'image[]', new Blob([new Uint8Array(image.data)], { type: image.mimeType }), image.filename);
  const upstream = new globalThis.Request('http://localhost/', { method: 'POST', body: form });
  req.headers['content-type'] = upstream.headers.get('content-type')!;
  (req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(await upstream.arrayBuffer());
  return 'edits';
}
