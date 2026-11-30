import { normalizeLegacyModelId, normalizeLegacyOpenRouterModels } from '../utils/legacyModelNormalizer';
import { writeMemberHint } from '../utils/startupGate';
import { PREFER_STUDIO_STORAGE_KEY } from '../utils/welcomeMode';
import { loadKeyStorageMode, serverKeysEnabled, resetKeyStorageMode } from './keyStorageMode';
import { getUserApiKeyStatus } from './userApiKeyService';
import { 
  createUserWithEmailAndPassword, 
  EmailAuthProvider,
  linkWithCredential,
  signInWithEmailAndPassword, 
  signInAnonymously,
  signOut, 
  updateProfile,
  deleteUser,
  User as FirebaseUser,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
} from "firebase/auth";
import { 
  doc, 
  setDoc, 
  getDoc, 
  updateDoc,
  deleteDoc,
  writeBatch,
  serverTimestamp
} from "firebase/firestore";
import { auth, db } from "./firebase";
import { User, UserPreferences, BrandColorDefinition, VisualStyleDefinition, GraphicTypeDefinition, AspectRatioDefinition, ToolbarPreset, Folder } from "../types";
import { BRAND_COLORS, VISUAL_STYLES, GRAPHIC_TYPES, ASPECT_RATIOS } from "../constants";

const defaultPreferences: UserPreferences = {
  brandColors: BRAND_COLORS,
  visualStyles: VISUAL_STYLES,
  graphicTypes: GRAPHIC_TYPES,
  aspectRatios: ASPECT_RATIOS,
  apiKeys: {},
  apiKeyStatus: {},
  // Default model for brand-new accounts: GPT Image 2.5.
  // App.loadResources / guestSelectedModel use the same id as their
  // code-level fallback so the UI matches across guest + first-login.
  selectedModel: 'openai-2.5',
  settings: {
    contributeByDefault: false,
    confirmDeleteHistory: true,
    confirmDeleteCurrent: true,
    defaultGraphicTypeId: 'infographic',
    defaultVisualStyleId: 'hand-drawn',
    defaultAspectRatio: '16:9',
    openaiImageQuality: 'auto',
    openaiImageBackground: 'auto',
  }
};

const ANONYMOUS_SESSION_TIMEOUT_MS = 10_000;
const ANONYMOUS_SESSION_TIMEOUT_MESSAGE =
  "PixTaffy couldn't start the temporary session needed for guest credits. Try again, or open PixTaffy in another browser.";

const anonymousSessionError = (): Error & { code?: string } => {
  const error = new Error(ANONYMOUS_SESSION_TIMEOUT_MESSAGE) as Error & { code?: string };
  error.code = 'guest/session-timeout';
  return error;
};

const startAnonymousSession = async (): Promise<string> => {
  const attempt = signInAnonymously(auth);
  return new Promise<string>((resolve, reject) => {
    const timeoutId = window.setTimeout(() => {
      reject(anonymousSessionError());
    }, ANONYMOUS_SESSION_TIMEOUT_MS);

    attempt.then((credential) => {
      window.clearTimeout(timeoutId);
      resolve(credential.user.uid);
    }, (error) => {
      window.clearTimeout(timeoutId);
      console.warn('[Guest] Anonymous session could not start:', error);
      reject(anonymousSessionError());
    });
  });
};

// Helper to remove non-serializable fields (like React components/icons) from preferences.
// Also defensively strips any `isAdmin` that slipped in from the in-memory User:
// the admin flag is a Firebase Auth custom claim, it must NEVER be persisted.
const sanitizePreferences = (prefs: UserPreferences): any => {
  // Belt-and-suspenders: `isAdmin` is not in the UserPreferences type, but a
  // caller might accidentally cast a User shape through here. Drop it loudly.
  if (prefs && (prefs as any).isAdmin !== undefined) {
    delete (prefs as any).isAdmin;
  }
  const clean: any = {};
  if (!serverKeysEnabled()) {
    // Only save settings and API keys. Arrays are managed via resourceService.
    // Legacy support: omit when empty so clearing the field actually persists.
    if (prefs.geminiApiKey && String(prefs.geminiApiKey).trim()) {
      clean.geminiApiKey = String(prefs.geminiApiKey).trim();
    }
    if (prefs.apiKeys) {
      // Strip empty-string entries so deleting a key in the UI actually clears it in Firestore.
      const trimmedKeys: { [modelId: string]: string } = {};
      for (const [modelId, value] of Object.entries(prefs.apiKeys)) {
        if (typeof value === 'string' && value.trim() !== '') {
          trimmedKeys[modelId] = value.trim();
        }
      }
      // Empty keys need no storage-mode lookup in profile security rules.
      // Preferences are replaced as a whole, so omission also clears old keys.
      if (Object.keys(trimmedKeys).length > 0) clean.apiKeys = trimmedKeys;
    }
  }
  if (serverKeysEnabled() && prefs.apiKeyStatus) clean.apiKeyStatus = prefs.apiKeyStatus;
  if (prefs.selectedModel) clean.selectedModel = normalizeLegacyModelId(prefs.selectedModel);
  if (prefs.systemPrompt) clean.systemPrompt = prefs.systemPrompt;
  // Enabled OpenRouter model slugs. An empty array is meaningful ("none
  // enabled") and distinct from undefined ("use curated defaults"), so
  // persist it whenever the field is an array at all.
  if (Array.isArray(prefs.openRouterModels)) {
    clean.openRouterModels = normalizeLegacyOpenRouterModels(prefs.openRouterModels).filter(
      (slug): slug is string => typeof slug === 'string' && slug.length > 0
    );
  }

  if (prefs.settings) {
    const s = prefs.settings;
    const settingsClean: any = {};
    if (s.contributeByDefault !== undefined) settingsClean.contributeByDefault = s.contributeByDefault;
    if (s.defaultGraphicTypeId) settingsClean.defaultGraphicTypeId = s.defaultGraphicTypeId;
    if (s.defaultVisualStyleId) settingsClean.defaultVisualStyleId = s.defaultVisualStyleId;
    if (s.defaultColorSchemeId) settingsClean.defaultColorSchemeId = s.defaultColorSchemeId;
    if (s.defaultAspectRatio) settingsClean.defaultAspectRatio = s.defaultAspectRatio;
    if (s.confirmDeleteHistory !== undefined) settingsClean.confirmDeleteHistory = s.confirmDeleteHistory;
    if (s.confirmDeleteCurrent !== undefined) settingsClean.confirmDeleteCurrent = s.confirmDeleteCurrent;
    if (s.openaiImageQuality) settingsClean.openaiImageQuality = s.openaiImageQuality;
    if (s.openaiImageBackground) settingsClean.openaiImageBackground = s.openaiImageBackground;
    if (Object.keys(settingsClean).length > 0) clean.settings = settingsClean;
  }

  if (Array.isArray(prefs.presets) && prefs.presets.length > 0) {
    // Drop undefined fields per preset because Firestore rejects them.
    clean.presets = prefs.presets.map(preset => {
      const p: any = {
        id: preset.id,
        name: preset.name,
        createdAt: preset.createdAt
      };
      if (preset.graphicTypeId) p.graphicTypeId = preset.graphicTypeId;
      if (preset.visualStyleId) p.visualStyleId = preset.visualStyleId;
      if (preset.colorSchemeId) p.colorSchemeId = preset.colorSchemeId;
      if (preset.aspectRatio) p.aspectRatio = preset.aspectRatio;
      if (preset.svgMode) p.svgMode = preset.svgMode;
      if (preset.selectedModel) p.selectedModel = normalizeLegacyModelId(preset.selectedModel);
      if (preset.openaiImageQuality) p.openaiImageQuality = preset.openaiImageQuality;
      if (preset.openaiImageBackground) p.openaiImageBackground = preset.openaiImageBackground;
      if (preset.customInstructions?.trim()) p.customInstructions = preset.customInstructions.trim().slice(0, 2000);
      return p;
    });
  }

  if (Array.isArray(prefs.folders) && prefs.folders.length > 0) {
    const idSet = new Set(
      prefs.folders
        .filter((folder) => folder && typeof folder.id === 'string')
        .map((folder) => folder.id as string)
    );
    clean.folders = prefs.folders
      .filter((folder) => folder && typeof folder.id === 'string' && typeof folder.name === 'string')
      .map((folder) => {
        const entry: Folder = {
          id: folder.id,
          name: folder.name,
          createdAt: typeof folder.createdAt === 'number' ? folder.createdAt : Date.now(),
        };
        if (
          typeof folder.parentId === 'string' &&
          folder.parentId.length > 0 &&
          folder.parentId !== folder.id &&
          idSet.has(folder.parentId)
        ) {
          entry.parentId = folder.parentId;
        }
        if (typeof folder.customInstructions === 'string') {
          const trimmed = folder.customInstructions.trim();
          if (trimmed.length > 0) entry.customInstructions = trimmed.slice(0, 4000);
        }
        if (typeof folder.sortOrder === 'number' && Number.isFinite(folder.sortOrder)) {
          entry.sortOrder = folder.sortOrder;
        }
        if (folder.useFolderPresets === true) {
          entry.useFolderPresets = true;
        }
        if (Array.isArray(folder.presets) && folder.presets.length > 0) {
          entry.presets = folder.presets.map((preset) => {
            const p: ToolbarPreset = {
              id: preset.id,
              name: preset.name,
              createdAt: preset.createdAt,
            };
            if (preset.graphicTypeId) p.graphicTypeId = preset.graphicTypeId;
            if (preset.visualStyleId) p.visualStyleId = preset.visualStyleId;
            if (preset.colorSchemeId) p.colorSchemeId = preset.colorSchemeId;
            if (preset.aspectRatio) p.aspectRatio = preset.aspectRatio;
            if (preset.svgMode) p.svgMode = preset.svgMode;
            if (preset.selectedModel) p.selectedModel = normalizeLegacyModelId(preset.selectedModel);
            if (preset.openaiImageQuality) p.openaiImageQuality = preset.openaiImageQuality;
      if (preset.openaiImageBackground) p.openaiImageBackground = preset.openaiImageBackground;
            if (preset.customInstructions?.trim()) p.customInstructions = preset.customInstructions.trim().slice(0, 2000);
            return p;
          });
        }
        return entry;
      });
  }

  if (typeof prefs.activeFolderId === 'string' && prefs.activeFolderId.length > 0) {
    clean.activeFolderId = prefs.activeFolderId;
  }

  if (typeof prefs.galleryViewFolderId === 'string' && prefs.galleryViewFolderId.length > 0) {
    clean.galleryViewFolderId = prefs.galleryViewFolderId;
  }

  if (typeof prefs.lastSeenWhatsNewId === 'string' && prefs.lastSeenWhatsNewId.length > 0) {
    clean.lastSeenWhatsNewId = prefs.lastSeenWhatsNewId;
  }

  if (Array.isArray(prefs.dismissedSpotlightIds) && prefs.dismissedSpotlightIds.length > 0) {
    const ids = prefs.dismissedSpotlightIds.filter(
      (id): id is string => typeof id === 'string' && id.length > 0
    );
    if (ids.length > 0) clean.dismissedSpotlightIds = Array.from(new Set(ids));
  }

  return clean;
};

// Helper to merge saved preferences with default icons (re-hydration)
const hydratePreferences = (savedPrefs: any): UserPreferences => {
  if (!savedPrefs) return defaultPreferences;
  const normalizePreset = (p: ToolbarPreset): ToolbarPreset => ({ ...p, selectedModel: p.selectedModel ? normalizeLegacyModelId(p.selectedModel) : undefined });
  savedPrefs = { ...savedPrefs, presets: Array.isArray(savedPrefs.presets) ? savedPrefs.presets.filter((p: ToolbarPreset) => p && typeof p.id === 'string' && typeof p.name === 'string').map(normalizePreset) : [] };
  const rawApiKeys =
    savedPrefs.apiKeys && typeof savedPrefs.apiKeys === 'object' ? savedPrefs.apiKeys : {};
  const cleanedApiKeys: { [k: string]: string } = {};
  for (const [k, v] of Object.entries(rawApiKeys)) {
    if (typeof v === 'string' && v.trim() !== '') {
      cleanedApiKeys[k] = v.trim();
    }
  }
  const legacyGeminiTrimmed =
    typeof savedPrefs.geminiApiKey === 'string' && savedPrefs.geminiApiKey.trim()
      ? savedPrefs.geminiApiKey.trim()
      : '';
  if (!cleanedApiKeys.gemini && legacyGeminiTrimmed) {
    cleanedApiKeys.gemini = legacyGeminiTrimmed;
  }


  return {
    // We don't load arrays from preferences anymore, but we need to return something 
    // to satisfy the type. The App will fetch real data from resourceService.
    brandColors: [], 
    visualStyles: [],
    graphicTypes: [],
    aspectRatios: [],
    ...(serverKeysEnabled() ? {} : { apiKeys: cleanedApiKeys, geminiApiKey: legacyGeminiTrimmed || undefined }),
    apiKeyStatus: savedPrefs.apiKeyStatus || {},
    openRouterModels: Array.isArray(savedPrefs.openRouterModels)
      ? normalizeLegacyOpenRouterModels(savedPrefs.openRouterModels.filter((s: unknown): s is string => typeof s === 'string'))
      : undefined,
    selectedModel: normalizeLegacyModelId(savedPrefs.selectedModel || 'openai-2.5'),
    systemPrompt: savedPrefs.systemPrompt,
    settings: {
      contributeByDefault: savedPrefs.settings?.contributeByDefault ?? defaultPreferences.settings?.contributeByDefault ?? false,
      defaultGraphicTypeId: savedPrefs.settings?.defaultGraphicTypeId,
      defaultVisualStyleId: savedPrefs.settings?.defaultVisualStyleId,
      defaultColorSchemeId: savedPrefs.settings?.defaultColorSchemeId,
      defaultAspectRatio: savedPrefs.settings?.defaultAspectRatio,
      confirmDeleteHistory: savedPrefs.settings?.confirmDeleteHistory ?? true,
      confirmDeleteCurrent: savedPrefs.settings?.confirmDeleteCurrent ?? true,
      openaiImageQuality: savedPrefs.settings?.openaiImageQuality,
      openaiImageBackground: savedPrefs.settings?.openaiImageBackground
    },
    presets: Array.isArray(savedPrefs.presets)
      ? (savedPrefs.presets as any[]).filter(p => p && typeof p.id === 'string' && typeof p.name === 'string') as ToolbarPreset[]
      : [],
    folders: Array.isArray(savedPrefs.folders)
      ? (() => {
          const raw = (savedPrefs.folders as any[]).filter(
            (f) => f && typeof f.id === 'string' && typeof f.name === 'string'
          );
          const idSet = new Set(raw.map((f) => f.id as string));
          return raw.map((f) => {
            const entry: Folder = {
              id: f.id,
              name: f.name,
              createdAt: typeof f.createdAt === 'number' ? f.createdAt : Date.now(),
            };
            if (
              typeof f.parentId === 'string' &&
              f.parentId.length > 0 &&
              f.parentId !== f.id &&
              idSet.has(f.parentId)
            ) {
              entry.parentId = f.parentId;
            }
            if (Array.isArray(f.presets)) entry.presets = f.presets.filter((p: ToolbarPreset) => p && typeof p.id === 'string' && typeof p.name === 'string').map(normalizePreset);
            if (typeof f.customInstructions === 'string') {
              const trimmed = f.customInstructions.trim();
              if (trimmed.length > 0) entry.customInstructions = trimmed.slice(0, 4000);
            }
            if (typeof f.sortOrder === 'number' && Number.isFinite(f.sortOrder)) {
              entry.sortOrder = f.sortOrder;
            }
            return entry;
          }) as Folder[];
        })()
      : [],
    activeFolderId:
      typeof savedPrefs.activeFolderId === 'string' && savedPrefs.activeFolderId.length > 0
        ? savedPrefs.activeFolderId
        : undefined,
    galleryViewFolderId:
      typeof savedPrefs.galleryViewFolderId === 'string' && savedPrefs.galleryViewFolderId.length > 0
        ? savedPrefs.galleryViewFolderId
        : undefined,
    lastSeenWhatsNewId:
      typeof savedPrefs.lastSeenWhatsNewId === 'string' && savedPrefs.lastSeenWhatsNewId.length > 0
        ? savedPrefs.lastSeenWhatsNewId
        : undefined,
    dismissedSpotlightIds: Array.isArray(savedPrefs.dismissedSpotlightIds)
      ? (savedPrefs.dismissedSpotlightIds as any[]).filter(
          (id): id is string => typeof id === 'string' && id.length > 0
        )
      : [],
  };
};

// Helper to transform Firebase User + Firestore Data into our User type.
// `isAdmin` is derived from the Auth custom claim - NEVER from Firestore data.
// `isDisabled` is persisted in Firestore and used to hard-block the account.
const transformUser = (firebaseUser: FirebaseUser, userData: any, isAdmin: boolean = false): User => {
  return {
    id: firebaseUser.uid,
    name: userData?.name || firebaseUser.displayName || 'User',
    username: userData?.username, // Map username from Firestore
    email: firebaseUser.email || '',
    emailVerified: firebaseUser.emailVerified,
    photoURL: userData?.photoURL || firebaseUser.photoURL || undefined, // Map photoURL
    photoDataUrl: typeof userData?.photoDataUrl === 'string' ? userData.photoDataUrl : undefined,
    preferences: userData?.preferences ? hydratePreferences(userData.preferences) : defaultPreferences,
    isAdmin,
    isDisabled: userData?.isDisabled === true,
  };
};

// Read the `admin` custom claim off the current session's token. Safe to call
// with a recently-signed-in user; falls back to `false` on any error.
const readAdminClaim = async (firebaseUser: FirebaseUser): Promise<boolean> => {
  try {
    const token = await firebaseUser.getIdTokenResult();
    return token.claims?.admin === true;
  } catch (err) {
    console.warn("Failed to read admin claim:", err);
    return false;
  }
};

type UserProfileSeed = {
  name?: string;
  username?: string;
  email?: string;
  preferences?: ReturnType<typeof sanitizePreferences>;
};

/** Create `users/{uid}` when Auth exists but Firestore profile write never landed. */
const ensureUserDocument = async (
  uid: string,
  seed: UserProfileSeed = {}
): Promise<Record<string, unknown>> => {
  const userRef = doc(db, "users", uid);
  // Server-key rules reject legacy plaintext profiles until migration completes.
  if (await loadKeyStorageMode()) await getUserApiKeyStatus();
  const snap = await getDoc(userRef);
  if (snap.exists()) {
    return snap.data() as Record<string, unknown>;
  }

  const fbUser = auth.currentUser?.uid === uid ? auth.currentUser : null;
  const profile = {
    name: seed.name ?? fbUser?.displayName ?? "User",
    username: seed.username ?? "",
    email: seed.email ?? fbUser?.email ?? "",
    preferences: seed.preferences ?? sanitizePreferences(defaultPreferences),
    createdAt: new Date().toISOString(),
  };

  await setDoc(userRef, profile);
  void ensureUsernameReservation(
    uid,
    profile.username || undefined,
    profile.email || undefined
  );
  return profile;
};

// Best-effort write of `lastSignInAt`. Never blocks the sign-in flow - the
// admin table can tolerate a missing value.
const recordSignIn = async (uid: string): Promise<void> => {
  try {
    await ensureUserDocument(uid);
    await updateDoc(doc(db, "users", uid), { lastSignInAt: serverTimestamp() });
  } catch (err) {
    console.warn("Failed to record lastSignInAt:", err);
  }
};

/** Lowercase doc id in `usernames` - uniqueness is case-insensitive. */
const normalizeUsernameKey = (username: string): string => username.trim().toLowerCase();

const usernameDocRef = (username: string) => doc(db, "usernames", normalizeUsernameKey(username));

const resolveEmailForSignIn = async (emailOrUsername: string): Promise<string> => {
  const identifier = emailOrUsername.trim();
  if (identifier.includes('@')) return identifier;

  const usernameSnap = await getDoc(usernameDocRef(identifier));
  if (!usernameSnap.exists()) {
    throw new Error('Username not found.');
  }
  const resolvedEmail = usernameSnap.data()?.email;
  if (typeof resolvedEmail !== 'string' || !resolvedEmail.includes('@')) {
    throw new Error('Username not found.');
  }
  return resolvedEmail.trim();
};

const loginErrorMessage = (error: unknown): string => {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'auth/invalid-credential' || code === 'auth/user-not-found' || code === 'auth/wrong-password') {
    return 'Invalid email or password.';
  }
  if (code === 'auth/invalid-email') {
    return 'Enter a valid email address.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Logging in is temporarily blocked on this browser after too many attempts. Wait a few minutes, then try once, or reset your password.';
  }
  if (code === 'auth/user-disabled') {
    return 'This account has been disabled. Contact PixTaffy support for help.';
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Email login is temporarily unavailable. Try again later.';
  }
  if (code === 'auth/network-request-failed') {
    return 'PixTaffy could not reach the login service. Check your connection and try again.';
  }
  if (code?.startsWith('auth/')) {
    return 'PixTaffy could not log you in. Try again in a moment.';
  }
  return (error as { message?: string } | null)?.message || 'Failed to log in.';
};

// Public `get` on `usernames/{key}` (see firestore.rules). Replaces querying
// `users` by username, which is admin-list-only and fails during signup/login.
const checkUsernameUnique = async (username: string, excludeUserId?: string): Promise<void> => {
  if (!username) return;

  const snap = await getDoc(usernameDocRef(username));
  if (!snap.exists()) return;

  const ownerUid = snap.data()?.uid as string | undefined;
  if (excludeUserId && ownerUid === excludeUserId) return;
  throw new Error("Username is already taken.");
};

const reserveUsername = async (uid: string, username: string, email: string): Promise<void> => {
  await setDoc(usernameDocRef(username), { uid, email });
};

const releaseUsername = async (username: string): Promise<void> => {
  const key = normalizeUsernameKey(username);
  if (!key) return;
  await deleteDoc(doc(db, "usernames", key));
};

/** Backfill `usernames` for accounts created before the lookup collection existed. */
const ensureUsernameReservation = async (
  uid: string,
  username: string | undefined,
  email: string | undefined
): Promise<void> => {
  if (!username?.trim() || !email?.trim()) return;
  try {
    const ref = usernameDocRef(username);
    const snap = await getDoc(ref);
    if (snap.exists() && snap.data()?.uid === uid) return;
    if (snap.exists() && snap.data()?.uid !== uid) return;
    await setDoc(ref, { uid, email: email.trim() });
  } catch (err) {
    console.warn("Failed to ensure username reservation:", err);
  }
};

export const authService = {
  ensureAnonymousSession: async (): Promise<string> => {
    await auth.authStateReady();
    if (auth.currentUser) return auth.currentUser.uid;
    return startAnonymousSession();
  },

  register: async (name: string, email: string, password: string, username?: string): Promise<User> => {
    try {
      if (!username) throw new Error("Username is required.");
      
      await checkUsernameUnique(username);

      const anonymousUser = auth.currentUser?.isAnonymous ? auth.currentUser : null;
      const userCredential = anonymousUser
        ? await linkWithCredential(anonymousUser, EmailAuthProvider.credential(email, password))
        : await createUserWithEmailAndPassword(auth, email, password);
      const user = userCredential.user;

      await updateProfile(user, { displayName: name });
      await user.getIdToken(true);
      await sendEmailVerification(user, {
        url: `${window.location.origin}/?verified=1`,
      });

      await loadKeyStorageMode();
      // Create the user document in Firestore - SANITIZED
      const newUserProfile = {
        name,
        username,
        email,
        preferences: sanitizePreferences(defaultPreferences),
        createdAt: new Date().toISOString()
      };

      const batch = writeBatch(db);
      batch.set(doc(db, "users", user.uid), newUserProfile);
      batch.set(usernameDocRef(username), { uid: user.uid, email });
      try {
        await batch.commit();
      } catch (batchError) {
        // Auth user exists but profile write failed (VPN/ad-block, offline, etc.).
        try {
          await deleteUser(user);
        } catch (deleteError) {
          console.warn("Failed to roll back Auth user after profile write error:", deleteError);
        }
        throw batchError;
      }

      return transformUser(user, newUserProfile);
    } catch (error: any) {
      console.error("Registration Error:", error);
      if (error.code === 'auth/email-already-in-use' || error.code === 'auth/credential-already-in-use') {
        throw new Error('This email is already registered.');
      } else if (error.code === 'auth/weak-password') {
        throw new Error('Password should be at least 6 characters.');
      }
      throw new Error(error.message || "Failed to register.");
    }
  },

  login: async (emailOrUsername: string, password: string): Promise<User> => {
    try {
      const email = await resolveEmailForSignIn(emailOrUsername);

      // Existing-account login cannot link an anonymous identity. The guest
      // image is already stored locally and App merges it after login, so end
      // the anonymous Firebase session before authenticating the account.
      if (auth.currentUser?.isAnonymous) await signOut(auth);
      const userCredential = await signInWithEmailAndPassword(auth, email, password);
      const user = userCredential.user;

      const docRef = doc(db, "users", user.uid);
      if (await loadKeyStorageMode()) await getUserApiKeyStatus();
      const docSnap = await getDoc(docRef);

      const userData = docSnap.exists()
        ? (docSnap.data() as Record<string, unknown>)
        : await ensureUserDocument(user.uid, {
            name: user.displayName || "User",
            email: user.email ?? "",
            preferences: sanitizePreferences(defaultPreferences),
          });

      await recordSignIn(user.uid);
      void ensureUsernameReservation(
        user.uid,
        userData.username as string | undefined,
        user.email ?? (userData.email as string | undefined)
      );
      const isAdmin = await readAdminClaim(user);
      return transformUser(user, userData, isAdmin);
    } catch (error: any) {
      console.error("Login Error:", error);
      throw new Error(loginErrorMessage(error));
    }
  },

  requestPasswordReset: async (emailOrUsername: string): Promise<void> => {
    try {
      const email = await resolveEmailForSignIn(emailOrUsername);
      await sendPasswordResetEmail(auth, email);
    } catch (error: any) {
      console.error("Password Reset Error:", error);
      if (error.code === 'auth/too-many-requests') {
        throw new Error('Password reset is temporarily blocked on this browser. Wait a few minutes and try again.');
      }
      if (error.code === 'auth/invalid-email') {
        throw new Error('Enter a valid email address.');
      }
      if (error.code === 'auth/network-request-failed') {
        throw new Error('PixTaffy could not reach the password reset service. Check your connection and try again.');
      }
      if (typeof error.code === 'string' && error.code.startsWith('auth/')) {
        throw new Error('Could not send the password reset email. Try again in a moment.');
      }
      throw new Error(error.message || 'Could not send the password reset email.');
    }
  },

  logout: async () => {
    try {
      resetKeyStorageMode();
      await signOut(auth);
      writeMemberHint(undefined, false);
      localStorage.removeItem(PREFER_STUDIO_STORAGE_KEY);
      localStorage.removeItem('banana_brand_session');
    } catch (error) {
      console.error("Logout Error:", error);
    }
  },

  resendVerification: async (): Promise<void> => {
    const current = auth.currentUser;
    if (!current) throw new Error('Log in before requesting a verification email.');
    if (current.emailVerified) return;
    await sendEmailVerification(current, { url: `${window.location.origin}/?verified=1` });
  },

  refreshEmailVerification: async (): Promise<boolean> => {
    const current = auth.currentUser;
    if (!current) return false;
    await current.reload();
    await current.getIdToken(true);
    return current.emailVerified;
  },

  getCurrentUser: (): Promise<User | null> => {
    return new Promise((resolve) => {
      const unsubscribe = onAuthStateChanged(auth, async (user) => {
        if (user && !user.isAnonymous) {
          try {
            const userData = await ensureUserDocument(user.uid);
            const isAdmin = await readAdminClaim(user);
            resolve(transformUser(user, userData, isAdmin));
          } catch (e) {
            console.error("Error fetching user profile:", e);
            resolve(null);
          }
        } else {
          resolve(null);
        }
        unsubscribe(); 
      });
    });
  },

  updateUserPreferences: async (userId: string, preferences: UserPreferences) => {
    try {
      const userRef = doc(db, "users", userId);
      await loadKeyStorageMode();
      const cleanPreferences = sanitizePreferences(preferences);

      await ensureUserDocument(userId, { preferences: cleanPreferences });
      if (await loadKeyStorageMode()) cleanPreferences.apiKeyStatus = await getUserApiKeyStatus();
      await updateDoc(userRef, {
        preferences: cleanPreferences
      });
    } catch (error) {
      console.error("Error updating preferences:", error);
      throw new Error("Failed to save preferences.");
    }
  },

  updateUserProfile: async (userId: string, data: { name?: string; username?: string; photoURL?: string; photoDataUrl?: string }) => {
    try {
      const userRef = doc(db, "users", userId);
      if (await loadKeyStorageMode()) await getUserApiKeyStatus();
      const existingSnap = await getDoc(userRef);
      const existing = existingSnap.exists() ? existingSnap.data() : {};
      const previousUsername = typeof existing.username === 'string' ? existing.username : '';
      const accountEmail =
        (typeof existing.email === 'string' && existing.email.includes('@')
          ? existing.email
          : auth.currentUser?.email) ?? '';

      if (data.username) {
        await checkUsernameUnique(data.username, userId);
      }

      // Firestore rejects `undefined` values, so only write fields the caller
      // actually provided. SettingsPage always passes the full triple, but
      // `photoURL` is commonly undefined for accounts without an avatar.
      const clean: Record<string, string> = {};
      if (typeof data.name === 'string' && data.name.length > 0) clean.name = data.name;
      if (typeof data.username === 'string' && data.username.length > 0) clean.username = data.username;
      if (typeof data.photoURL === 'string' && data.photoURL.length > 0) clean.photoURL = data.photoURL;
      if (typeof data.photoDataUrl === 'string' && data.photoDataUrl.startsWith('data:image/')) {
        clean.photoDataUrl = data.photoDataUrl;
      }

      if (Object.keys(clean).length > 0) {
        await updateDoc(userRef, clean);
      }

      if (data.username && accountEmail) {
        const prevKey = previousUsername ? normalizeUsernameKey(previousUsername) : '';
        const nextKey = normalizeUsernameKey(data.username);
        if (prevKey && prevKey !== nextKey) {
          await releaseUsername(previousUsername);
        }
        if (prevKey !== nextKey) {
          await reserveUsername(userId, data.username, accountEmail);
        }
      }

      // If name or photo changed, update Auth profile too. Passing undefined to
      // updateProfile is safe (the SDK treats it as "no change") but we still
      // fall back to the current value so we don't accidentally null anything.
      if (auth.currentUser && auth.currentUser.uid === userId) {
        await updateProfile(auth.currentUser, {
            displayName: clean.name ?? auth.currentUser.displayName ?? undefined,
            photoURL: clean.photoURL ?? auth.currentUser.photoURL ?? undefined
        });
      }
    } catch (error: any) {
      console.error("Error updating user profile:", error);
      throw new Error(error.message || "Failed to update profile.");
    }
  },
  
  hydrateMemberSession: async (uid: string): Promise<{ isAdmin: boolean; preferences?: Partial<UserPreferences> }> => {
    const member = auth.currentUser;
    if (!member || member.isAnonymous || member.uid !== uid) return { isAdmin: false };
    const [isAdmin, preferences] = await Promise.all([
      readAdminClaim(member),
      (async () => {
        if (await loadKeyStorageMode()) {
          const apiKeyStatus = await getUserApiKeyStatus();
          return { apiKeyStatus, apiKeys: {}, geminiApiKey: undefined };
        }
      })().catch(error => console.warn('Key storage hydration failed:', error)),
    ]);
    void recordSignIn(uid);
    return { isAdmin, preferences: preferences || undefined };
  },

  onAuthStateChange: (
    callback: (user: User | null) => void,
    onError?: (error: unknown) => void,
    onMemberIdentified?: () => void,
    onMemberError?: (error: unknown) => void,
  ) => {
    console.info('[Startup] Firebase Auth observer: subscribed');
    return onAuthStateChanged(auth, async (user) => {
      console.info(`[Startup] Firebase Auth observer: settled (${user && !user.isAnonymous ? 'member' : 'guest'})`);
      try {
        writeMemberHint(undefined, !!user && !user.isAnonymous);
        if (user && !user.isAnonymous) {
          onMemberIdentified?.();
          // Let the released startup gate render before migration and profile loading.
          await new Promise<void>(resolve => window.setTimeout(resolve, 0));
          const profileStartedAt = performance.now();
          const userData = await ensureUserDocument(user.uid);
          console.info(`[Startup] User profile: settled in ${Math.round(performance.now() - profileStartedAt)}ms`);
          callback(transformUser(user, userData, false));
        } else {
          resetKeyStorageMode();
          callback(null);
        }
      } catch (error) {
        console.error('[Startup] Auth profile hydration failed:', error);
        if (user && !user.isAnonymous) onMemberError?.(error);
        else onError?.(error);
      }
    }, (error) => {
      console.error('[Startup] Firebase Auth observer failed:', error);
      onError?.(error);
    });
  }
};
