export type ZipEntry = {
  name: string;
  method: number;
  csize: number;
  size: number;
  offset: number;
  nameLength: number;
};
export type ZipEnd = { entries: number; directorySize: number; directoryOffset: number };

const [END_SIG, CENTRAL_SIG, LOCAL_SIG, SENTINEL] = [
  0x06054b50, 0x02014b50, 0x04034b50, 0xffffffff,
];
const ZIP64_ERR = "The archive is zip64, which the updater does not read piecewise.";
export const [END_SEARCH, LOCAL_HEADER] = [22 + 0xffff, 30];

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

export const parseEnd = (tail: Uint8Array): ZipEnd => {
  const d = view(tail);
  for (let at = tail.length - 22; at >= 0; at -= 1) {
    if (d.getUint32(at, true) !== END_SIG || at + 22 + d.getUint16(at + 20, true) !== tail.length)
      continue;
    const [entries, directorySize, directoryOffset] = [
      d.getUint16(at + 10, true),
      d.getUint32(at + 12, true),
      d.getUint32(at + 16, true),
    ];
    if (entries === 0xffff || directorySize === SENTINEL || directoryOffset === SENTINEL)
      throw new Error(ZIP64_ERR);
    return { entries, directorySize, directoryOffset };
  }
  throw new Error("The archive has no end record.");
};

export const parseDirectory = (bytes: Uint8Array, entries: number): Map<string, ZipEntry> => {
  const [d, found, dec] = [view(bytes), new Map<string, ZipEntry>(), new TextDecoder()];
  let at = 0;
  for (let i = 0; i < entries; i += 1) {
    if (at + 46 > bytes.length || d.getUint32(at, true) !== CENTRAL_SIG)
      throw new Error("The archive's directory is damaged.");
    const [flags, method] = [d.getUint16(at + 8, true), d.getUint16(at + 10, true)];
    const [csize, size, offset] = [
      d.getUint32(at + 20, true),
      d.getUint32(at + 24, true),
      d.getUint32(at + 42, true),
    ];
    const [nameLength, extra, comment] = [
      d.getUint16(at + 28, true),
      d.getUint16(at + 30, true),
      d.getUint16(at + 32, true),
    ];
    if (at + 46 + nameLength > bytes.length) throw new Error("The archive's directory is damaged.");
    const name = dec.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    if ((flags & 1) !== 0) throw new Error(`The archive's ${name} is encrypted.`);
    if (csize === SENTINEL || size === SENTINEL || offset === SENTINEL) throw new Error(ZIP64_ERR);
    if (found.has(name)) throw new Error(`The archive lists ${name} twice.`);
    found.set(name, { name, method, csize, size, offset, nameLength });
    at += 46 + nameLength + extra + comment;
  }
  return found;
};

export const parseLocal = (header: Uint8Array): { nameLength: number; extraLength: number } => {
  if (header.length < LOCAL_HEADER) throw new Error("The archive ended inside a file's header.");
  const d = view(header);
  if (d.getUint32(0, true) !== LOCAL_SIG)
    throw new Error("The archive has no file where its directory says one starts.");
  return { nameLength: d.getUint16(26, true), extraLength: d.getUint16(28, true) };
};
