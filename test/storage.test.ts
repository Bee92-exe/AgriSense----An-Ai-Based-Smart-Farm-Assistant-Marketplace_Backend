import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { env } from '../src/config/env';
import {
  avatarPublicUrl,
  cleanupTempFile,
  deleteAvatarImage,
  readUploadedFile,
  rotateLocalUploads,
  uploadAvatarImage,
  uploadCropScanImage,
} from '../src/services/storageService';

/**
 * These cover the filesystem boundary rather than the bucket: the paths this
 * service is handed come from multer, and the point of the containment rule is
 * that a path which does *not* come from multer is refused instead of followed.
 */
describe('storage path containment', () => {
  let dir: string;
  let outside: string;

  // The bucket credentials are cleared for the suite so the fallback path is
  // exercised on every machine, not only on one where they happen to be unset.
  let savedUrl: string | undefined;
  let savedKey: string | undefined;

  beforeEach(() => {
    savedUrl = env.SUPABASE_URL;
    savedKey = env.SUPABASE_SERVICE_ROLE_KEY;
    env.SUPABASE_URL = undefined;
    env.SUPABASE_SERVICE_ROLE_KEY = undefined;

    // A sibling directory as well as a parent: the prefix case (`uploads-evil`)
    // is the one a naive `startsWith` check gets wrong.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agrisense-storage-'));
    dir = path.join(root, 'uploads');
    outside = path.join(root, 'uploads-evil');
    fs.mkdirSync(dir);
    fs.mkdirSync(outside);
  });

  afterEach(() => {
    env.SUPABASE_URL = savedUrl;
    env.SUPABASE_SERVICE_ROLE_KEY = savedKey;
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  describe('readUploadedFile', () => {
    it('reads a temporary file inside the uploads directory', () => {
      const file = path.join(dir, 'scan.jpg');
      fs.writeFileSync(file, 'leaf-bytes');

      expect(readUploadedFile(file, { uploadsDir: dir }).toString()).toBe('leaf-bytes');
    });

    it('refuses to read outside the uploads directory', () => {
      const secret = path.join(path.dirname(dir), 'secret.txt');
      fs.writeFileSync(secret, 'not-for-you');

      expect(() => readUploadedFile(secret, { uploadsDir: dir })).toThrow(
        /Uploaded image is missing/,
      );
      expect(() =>
        readUploadedFile(path.join(dir, '..', 'secret.txt'), { uploadsDir: dir }),
      ).toThrow(/Uploaded image is missing/);
    });

    it('refuses an absolute path outside the directory', () => {
      expect(() => readUploadedFile(path.join(os.tmpdir(), 'elsewhere.jpg'), { uploadsDir: dir }))
        .toThrow(/Uploaded image is missing/);
    });

    it('refuses a sibling directory that shares the prefix', () => {
      // The naive guard `resolved.startsWith(base)` would accept this.
      const file = path.join(outside, 'scan.jpg');
      fs.writeFileSync(file, 'x');

      expect(() => readUploadedFile(file, { uploadsDir: dir })).toThrow(
        /Uploaded image is missing/,
      );
    });

    it('accepts a file whose name merely starts with dots', () => {
      // `..foo` is a legal name inside the directory; only a real `..` segment
      // is a traversal, so the check must not reject it.
      const file = path.join(dir, '..foo');
      fs.writeFileSync(file, 'dotted');

      expect(readUploadedFile(file, { uploadsDir: dir }).toString()).toBe('dotted');
    });
  });

  describe('cleanupTempFile', () => {
    it('deletes a temporary file inside the uploads directory', () => {
      const file = path.join(dir, 'scan.jpg');
      fs.writeFileSync(file, 'x');

      expect(cleanupTempFile(file, dir)).toBe(true);
      expect(fs.existsSync(file)).toBe(false);
    });

    it('leaves a file outside the uploads directory alone', () => {
      const file = path.join(outside, 'keep.jpg');
      fs.writeFileSync(file, 'x');

      expect(cleanupTempFile(file, dir)).toBe(false);
      expect(fs.existsSync(file)).toBe(true);
    });

    it('refuses a traversal that points at a real file', () => {
      const file = path.join(path.dirname(dir), 'keep.jpg');
      fs.writeFileSync(file, 'x');

      expect(cleanupTempFile(path.join(dir, '..', 'keep.jpg'), dir)).toBe(false);
      expect(fs.existsSync(file)).toBe(true);
    });

    it('reports false for a file that is not there', () => {
      expect(cleanupTempFile(path.join(dir, 'absent.jpg'), dir)).toBe(false);
    });

    it('reports false for no path at all', () => {
      expect(cleanupTempFile(null, dir)).toBe(false);
      expect(cleanupTempFile(undefined, dir)).toBe(false);
    });
  });

  describe('rotateLocalUploads', () => {
    const hour = 60 * 60 * 1000;

    function touch(name: string, ageMs: number, nowMs: number): string {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'x');
      const stamp = new Date(nowMs - ageMs);
      fs.utimesSync(file, stamp, stamp);
      return file;
    }

    it('removes files past the age limit and keeps the rest', () => {
      const nowMs = Date.now();
      const old = touch('old.jpg', 30 * hour, nowMs);
      const fresh = touch('fresh.jpg', 1 * hour, nowMs);

      const removed = rotateLocalUploads({ uploadsDir: dir, nowMs });

      expect(removed).toBe(1);
      expect(fs.existsSync(old)).toBe(false);
      expect(fs.existsSync(fresh)).toBe(true);
    });

    it('trims the oldest files once the count limit is passed', () => {
      const nowMs = Date.now();
      const first = touch('a.jpg', 3 * hour, nowMs);
      const second = touch('b.jpg', 2 * hour, nowMs);
      const third = touch('c.jpg', 1 * hour, nowMs);

      const removed = rotateLocalUploads({ uploadsDir: dir, maxFiles: 1, nowMs });

      expect(removed).toBe(2);
      expect(fs.existsSync(first)).toBe(false);
      expect(fs.existsSync(second)).toBe(false);
      expect(fs.existsSync(third)).toBe(true);
    });

    it('does nothing when the directory does not exist', () => {
      expect(rotateLocalUploads({ uploadsDir: path.join(dir, 'absent') })).toBe(0);
    });
  });

/**
 * Profile photos have a different lifecycle from scans: they are public and
 * they outlive the request, so the reference in the database has to resolve
 * without a signing call.
 */
describe('avatar storage', () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
  let dir: string;
  let savedUrl: string | undefined;
  let savedKey: string | undefined;

  beforeEach(() => {
    savedUrl = env.SUPABASE_URL;
    savedKey = env.SUPABASE_SERVICE_ROLE_KEY;
    env.SUPABASE_URL = undefined;
    env.SUPABASE_SERVICE_ROLE_KEY = undefined;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agrisense-avatar-'));
  });

  afterEach(() => {
    env.SUPABASE_URL = savedUrl;
    env.SUPABASE_SERVICE_ROLE_KEY = savedKey;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('resolves a storage reference to a public object URL', () => {
    env.SUPABASE_URL = 'https://project.supabase.co';

    expect(avatarPublicUrl('storage:avatars/u1-1.png')).toBe(
      'https://project.supabase.co/storage/v1/object/public/avatars/u1-1.png',
    );
  });

  it('returns null rather than a broken URL when storage is not configured', () => {
    // An account would fall back to its initials; a URL under `undefined` would
    // render a broken image instead.
    expect(avatarPublicUrl('storage:avatars/u1.png')).toBeNull();
  });

  it('keeps a development reference served by the local mount', () => {
    expect(avatarPublicUrl('/avatars/u1.png')).toContain('/avatars/u1.png');
  });

  it('ignores a reference it does not recognise', () => {
    expect(avatarPublicUrl('javascript:alert(1)')).toBeNull();
    expect(avatarPublicUrl('storage:missing-slash')).toBeNull();
    expect(avatarPublicUrl(null)).toBeNull();
  });

  it('writes the development fallback and reports its URL', async () => {
    const result = await uploadAvatarImage(pngBytes, 'image/png', 'user-1', { dir });

    expect(result.isRemote).toBe(false);
    expect(result.storedRef).toMatch(/^\/avatars\//);
    expect(fs.existsSync(path.join(dir, result.filename))).toBe(true);
    expect(result.url).toContain(`/avatars/${result.filename}`);
  });

  it('refuses empty bytes', async () => {
    await expect(uploadAvatarImage(Buffer.alloc(0), 'image/png', 'user-1', { dir })).rejects.toThrow(
      /empty/i,
    );
  });

  it('removes only the file it stored', async () => {
    const result = await uploadAvatarImage(pngBytes, 'image/png', 'user-1', { dir });
    fs.writeFileSync(path.join(dir, 'someone-else.png'), 'x');

    expect(await deleteAvatarImage(result.storedRef, { dir })).toBe(true);
    expect(fs.existsSync(path.join(dir, result.filename))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'someone-else.png'))).toBe(true);
  });

  it('does nothing for a reference that is not an avatar', async () => {
    expect(await deleteAvatarImage(null, { dir })).toBe(false);
    expect(await deleteAvatarImage('https://example.com/x.png', { dir })).toBe(false);
  });
});

  describe('uploadCropScanImage', () => {
    it('refuses a path outside the uploads directory', async () => {
      const secret = path.join(path.dirname(dir), 'secret.jpg');
      fs.writeFileSync(secret, Buffer.from([0xff, 0xd8, 0xff, 0x00]));

      await expect(
        uploadCropScanImage(secret, 'leaf.jpg', 'image/jpeg', { uploadsDir: dir }),
      ).rejects.toThrow(/Uploaded image is missing/);
    });

    it('still uploads a file that is inside it', async () => {
      // Credentials are cleared in beforeEach, so this lands on the development
      // fallback — which is the path that has to keep working.
      const file = path.join(dir, 'scan.jpg');
      fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0x00]));

      const result = await uploadCropScanImage(file, 'leaf.jpg', 'image/jpeg', {
        uploadsDir: dir,
      });

      expect(result.isRemote).toBe(false);
      expect(result.storagePath).toBe(`local:${path.basename(file)}`);
      expect(result.url).toContain('/uploads/');
    });

    it('rotates the uploads directory, not the working directory', async () => {
      // The fallback used to derive its rotation target from
      // `path.dirname(filePath)`, which for a bare filename is the working
      // directory. A stale file in the real uploads directory proves which one
      // it actually trimmed.
      const stale = path.join(dir, 'stale.jpg');
      fs.writeFileSync(stale, 'x');
      const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
      fs.utimesSync(stale, old, old);

      // A bare filename: `path.dirname` of this is the working directory, which
      // is the wrong place to trim.
      fs.writeFileSync(path.join(dir, 'scan.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0x00]));

      const result = await uploadCropScanImage('scan.jpg', 'leaf.jpg', 'image/jpeg', {
        uploadsDir: dir,
      });

      expect(result.storagePath).toBe('local:scan.jpg');
      expect(fs.existsSync(stale)).toBe(false);
    });
  });
});
