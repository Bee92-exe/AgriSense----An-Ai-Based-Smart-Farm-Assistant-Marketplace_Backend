import type { Prisma } from '../generated/prisma/client';
import { publicApiBase } from '../services/storageService';

/**
 * The avatar column holds a path (`/avatars/abc.jpg`), not a URL, so the same
 * row works behind localhost today and a real host later. The app needs an
 * absolute URL to hand to `Image.network`, so it is composed here.
 */
function absoluteAvatar(stored: string | null | undefined): string | null {
  if (!stored) return null;
  if (stored.startsWith('http')) return stored;
  return `${publicApiBase()}${stored.startsWith('/') ? '' : '/'}${stored}`;
}

/**
 * The public projection of a user. passwordHash, tokenVersion, lockout state
 * and reset bookkeeping must never be selected into a response.
 *
 * Profile rows are selected here so every auth response can carry the vendor or
 * expert details the Flutter models expect without a second query.
 */
export const publicUserSelect = {
  id: true,
  name: true,
  mobileNumber: true,
  role: true,
  status: true,
  location: true,
  /// The app renders the voice selector from this, so it has to survive every
  /// auth response — otherwise the toggle would show "female" after each login
  /// until the profile screen happened to be opened.
  voiceGender: true,
  createdAt: true,
  /// Every role can set one, so it belongs in the shared projection rather than
  /// in each role's branch.
  avatarUrl: true,
  farmerProfile: {
    select: { landSize: true, cropPreferences: true, farmLocation: true },
  },
  vendorProfile: {
    select: { shopName: true, verificationStatus: true },
  },
  expertProfile: {
    select: { specialization: true, certification: true },
  },
} satisfies Prisma.UserSelect;

export type PublicUserRecord = Prisma.UserGetPayload<{ select: typeof publicUserSelect }>;

/**
 * One vocabulary for vendor verification.
 *
 * The admin flow writes `VERIFIED`; an older seed wrote `ACTIVE`; the app models
 * `verified`. Anything that asked "is this shop verified?" used to pick one of
 * the three and disagree with the others, which is how a properly approved shop
 * could still show "not verified yet" on its own dashboard.
 */
export function isVendorVerified(status: string | null | undefined): boolean {
  const raw = (status ?? '').toUpperCase();
  return raw === 'VERIFIED' || raw === 'ACTIVE';
}

/** The wire value `VendorProfile.isVerified` in the app reads. */
export function wireVendorStatus(status: string | null | undefined): string {
  return isVendorVerified(status) ? 'verified' : (status ?? 'pending').toLowerCase();
}

function parseCropPreferences(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // Older rows stored a comma-separated string rather than JSON.
  }
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * The wire user defined by `API_SPEC.md` §1: snake_case fields and lowercase
 * enum values, even though Prisma stores uppercase enum members.
 */
export function toPublicUser(user: PublicUserRecord) {
  return {
    id: user.id,
    name: user.name,
    mobile: user.mobileNumber,
    role: user.role.toLowerCase(),
    status: user.status.toLowerCase(),
    district: user.location ?? null,
    farm_size: user.farmerProfile?.landSize ?? null,
    avatar_url: absoluteAvatar(user.avatarUrl),
    crop_preferences: parseCropPreferences(user.farmerProfile?.cropPreferences),
    language: 'bn',
    high_contrast: false,
    voice_mode: false,
    /// Lower-case on the wire like role and status, even though the column is an
    /// upper-case enum: the app switches on 'female' / 'male' and should not
    /// have to know which spelling the database happens to use.
    voice_gender: user.voiceGender.toLowerCase(),
    ...(user.role === 'VENDOR' && user.vendorProfile
      ? {
          vendor: {
            shop_name: user.vendorProfile.shopName,
            verification_status: wireVendorStatus(user.vendorProfile.verificationStatus),
          },
        }
      : {}),
    ...(user.role === 'EXPERT' && user.expertProfile
      ? {
          expert: {
            specialization: user.expertProfile.specialization,
            certification: user.expertProfile.certification,
          },
        }
      : {}),
  };
}

export const adminVendorInclude = {
  user: {
    select: { name: true, mobileNumber: true, location: true, createdAt: true },
  },
} satisfies Prisma.VendorInclude;

export type AdminVendorRecord = Prisma.VendorGetPayload<{ include: typeof adminVendorInclude }>;

/** One vendor application in the admin approval list. */
export function toAdminVendor(vendor: AdminVendorRecord, reason?: string | null) {
  return {
    id: vendor.id,
    shop_name: vendor.shopName,
    owner_name: vendor.user.name,
    owner_mobile: vendor.user.mobileNumber,
    district: vendor.user.location ?? '',
    license_no: vendor.businessLicense ?? '',
    status: wireVendorStatus(vendor.verificationStatus),
    submitted_at: vendor.user.createdAt.toISOString(),
    ...(reason ? { reason } : {}),
  };
}

export const platformUserSelect = {
  id: true,
  name: true,
  mobileNumber: true,
  role: true,
  status: true,
  location: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

export type PlatformUserRecord = Prisma.UserGetPayload<{ select: typeof platformUserSelect }>;

/** One account in the admin user list. */
export function toPlatformUser(user: PlatformUserRecord, reason?: string | null) {
  return {
    id: user.id,
    name: user.name,
    mobile: user.mobileNumber,
    role: user.role.toLowerCase(),
    status: user.status.toLowerCase(),
    district: user.location ?? '',
    joined_at: user.createdAt.toISOString(),
    ...(reason ? { reason } : {}),
  };
}
