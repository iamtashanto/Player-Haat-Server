import sharp from "sharp";

const swatch = { create: { width: 100, height: 100, channels: 3 as const, background: "#376649" } };
export const [JPEG, PNG, WEBP] = await Promise.all([
  sharp(swatch).jpeg().toBuffer(),
  sharp(swatch).png().toBuffer(),
  sharp(swatch).webp().toBuffer(),
]) as [Buffer, Buffer, Buffer];

// A 16x16 synthetic HEVC swatch. Sharp's portable build cannot encode HEVC.
export const HEIC = Buffer.from("AAAAJGZ0eXBoZWljAAAAAG1pZjFNaVBybWlhZk1pSEJoZWljAAABw21ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAAADnBpdG0AAAAAAAEAAAA4aWluZgAAAAAAAgAAABVpbmZlAgAAAAABAABodmMxAAAAABVpbmZlAgAAAQACAABFeGlmAAAAABppcmVmAAAAAAAAAA5jZHNjAAIAAQABAAAA5mlwcnAAAADFaXBjbwAAABNjb2xybmNseAACAAIABoAAAAAMY2xsaQDLAEAAAAAUaXNwZQAAAAAAAAAQAAAAEAAAAAlpcm90AAAAABBwaXhpAAAAAAMICAgAAABxaHZjQwEDcAAAALAAAAAAAB7wAPz9+PgAAAsDoAABABdAAQwB//8DcAAAAwCwAAADAAADAB5wJKEAAQAjQgEBA3AAAAMAsAAAAwAAAwAeoBQgQcCTDOIe5FlU3AgIGAKiAAEACUQBwGFyyEBTJAAAABlpcG1hAAAAAAAAAAEAAQaBAgMFhoQAAAAsaWxvYwAAAABEAAACAAEAAAABAAACQwAAADsAAgAAAAEAAAH3AAAATAAAAAFtZGF0AAAAAAAAAJcAAAAGRXhpZgAATU0AKgAAAAgAAwEaAAUAAAABAAAAMgEbAAUAAAABAAAAOgEoAAMAAAABAAIAAAAAAAAAAAAZAAAAAQAAABkAAAABAAAANygBr6LyRoF8//1H///Bf/+33vVf/n+fI1Gp/eSPdMsmf6Ag+cI51SKQP97yPQi9hX4K3CEmyK4=", "base64");
export const NOT_AN_IMAGE = Buffer.from("<?php system($_GET['c']); ?> definitely not an image");
// JPEG decoders permit extra bytes after the end-of-image marker.
export const bigImage = (bytes: number) => Buffer.concat([JPEG, Buffer.alloc(bytes - JPEG.length, 7)]);
