/**
 * Auth merge, mirroring the v2 sync's `mergeAuth` / `mergeAuthParams` and how it then applied the result
 * to postman-collection's `RequestAuth` (`use` / `authorizeUsing`). A v2 auth holds one parameter list per
 * auth type; a v3 auth holds only the credentials of its own type, so "the stored params of type X" are the
 * stored credentials when the stored auth is of type X, and none otherwise.
 *
 * The specification owns the auth type and a few credential keys per type (`ALLOWED_AUTH_PARAM_KEYS_BY_TYPE`);
 * every other credential keeps its stored value, so the user's secrets survive a sync.
 */
import {
  ALLOWED_AUTH_PARAM_KEYS_BY_TYPE,
  AUTH_TYPES,
  V3_AUTH_CREDENTIAL_KEYS,
  V3Auth,
  V3Credential,
  isRecord
} from '../../shared';

type AuthParams = { key: string; value?: unknown }[];

/**
 * The credentials an auth holds for a type (none when it is of another type).
 * @param {V3Auth | undefined} auth - The auth
 * @param {string} type - The auth type
 * @returns {AuthParams | undefined} The credentials
 */
function paramsOfType(auth: V3Auth | undefined, type: string): AuthParams | undefined {
  return auth && auth.type === type && Array.isArray(auth.credentials) ? auth.credentials : undefined;
}

/**
 * The credentials with a string key, as postman-collection keeps them (`undefined` when there are none).
 * @param {AuthParams | undefined} params - The credentials
 * @returns {AuthParams | undefined} The usable credentials
 */
function usableParams(params: AuthParams | undefined): AuthParams | undefined {
  const usable = (params ?? []).filter((param) => {
    return param && typeof param.key === 'string';
  });

  return usable.length > 0 ? usable : undefined;
}

/**
 * Upserts credentials by key into a list: an existing one takes the new value, a new one is appended
 * (postman-collection's `VariableList#assimilate`).
 * @param {AuthParams} params - The list
 * @param {AuthParams} upserts - The credentials to upsert
 * @returns {V3Credential[]} The list after the upsert
 */
function assimilateParams(params: AuthParams, upserts: AuthParams): V3Credential[] {
  const result: V3Credential[] = params.map((param) => {
    return { key: param.key, value: param.value };
  });

  upserts.forEach((upsert) => {
    const existing = result.find((param) => {
      return param.key === upsert.key;
    });

    if (existing) {
      existing.value = upsert.value;
    }
    else {
      result.push({ key: upsert.key ?? '', value: upsert.value });
    }
  });

  return result;
}

/**
 * The auth type and credentials to apply (v2 `mergeAuth` followed by `mergeAuthParams`), or `null` when
 * nothing is applied.
 * @param {V3Auth | undefined} latestAuth - The specification-generated auth
 * @param {V3Auth | undefined} storedAuth - The stored auth (may contain user secrets)
 * @returns {{ type: string, params: AuthParams | undefined } | null} The auth to apply
 */
function authToApply(
  latestAuth: V3Auth | undefined,
  storedAuth: V3Auth | undefined
): { type: string; params: AuthParams | undefined } | null {
  const latestType = isRecord(latestAuth) ? latestAuth.type : undefined,
    type = latestType || storedAuth?.type;

  if (!type) {
    return null;
  }

  if (type === AUTH_TYPES.BASIC || type === AUTH_TYPES.BEARER || type === AUTH_TYPES.DIGEST) {
    // v2 takes `existing.basic || existing.bearer || existing.digest`, whichever the stored auth has
    const storedType = storedAuth?.type,
      preservedType = [AUTH_TYPES.BASIC, AUTH_TYPES.BEARER, AUTH_TYPES.DIGEST].find((candidate) => {
        return candidate === storedType;
      });

    return { type, params: preservedType ? usableParams(paramsOfType(storedAuth, preservedType)) : undefined };
  }

  if (type !== AUTH_TYPES.API_KEY && type !== AUTH_TYPES.OAUTH2) {
    return null;
  }

  const allowedKeys = ALLOWED_AUTH_PARAM_KEYS_BY_TYPE[type],
    // The stored params of this type, with the specification's allowed keys upserted (v2 `mergeAllowedAuthParams`)
    merged: AuthParams = (paramsOfType(storedAuth, type) ?? []).map((param) => {
      return { ...param };
    });

  if (latestType === type && Array.isArray(latestAuth?.credentials)) {
    latestAuth.credentials.forEach((param) => {
      const key = typeof param?.key === 'string' ? param.key : undefined;

      if (!key || !allowedKeys.has(key)) {
        return;
      }

      const existing = merged.find((candidate) => {
        return candidate.key === key;
      });

      if (existing) {
        existing.value = param.value;
      }
      else {
        merged.push({ key, value: param.value });
      }
    });
  }

  return { type, params: usableParams(merged) };
}

/**
 * Builds a v3 auth of a type with its credentials. It keeps the stored auth's `id` when the type is
 * unchanged (the credential set is the same one), and the `name` / `description` of the auth it is applied
 * to, or else of the stored one, when that one is of the same type.
 * @param {string} type - The auth type
 * @param {V3Credential[]} credentials - The credentials
 * @param {V3Auth | undefined} currentAuth - The auth the result is applied to
 * @param {V3Auth | undefined} storedAuth - The stored auth
 * @returns {V3Auth} The auth
 */
function buildAuth(
  type: string,
  credentials: V3Credential[],
  currentAuth: V3Auth | undefined,
  storedAuth: V3Auth | undefined
): V3Auth {
  const sameTypeStored = storedAuth?.type === type ? storedAuth : undefined,
    labelSource = currentAuth?.type === type ? currentAuth : sameTypeStored;

  return {
    ...(sameTypeStored?.id !== undefined && { id: sameTypeStored.id }),
    ...(labelSource?.name !== undefined && { name: labelSource.name }),
    ...(labelSource?.description !== undefined && { description: labelSource.description }),
    type,
    credentials: toV3Credentials(type, credentials)
  };
}

/**
 * The credentials a v3 auth of a type holds: those with a value, and for a type with a fixed credential set
 * (`V3_AUTH_CREDENTIAL_KEYS`), only its keys, in its order. The v2 merge works on v2 param lists, which hold any
 * key (e.g. a basic auth's username carried over to a bearer auth); in the v3 model they aren't kept.
 * @param {string} type - The auth type
 * @param {V3Credential[]} credentials - The merged credentials
 * @returns {V3Credential[]} The credentials as stored
 */
function toV3Credentials(type: string, credentials: V3Credential[]): V3Credential[] {
  const withValue = credentials.filter((credential) => {
      return credential.value !== undefined;
    }),
    keys = V3_AUTH_CREDENTIAL_KEYS[type];

  if (!keys) {
    return withValue;
  }

  return keys.flatMap((key) => {
    const credential = withValue.find((candidate) => {
      return candidate.key === key;
    });

    return credential ? [credential] : [];
  });
}

/**
 * The merged auth of a node.
 *
 * `currentAuth` is the node's auth right before the merge applies: for a request, v2 first replaced it with
 * the specification's auth when there is one (`Request#update`), so that is `latestAuth ?? storedAuth`; for
 * a collection or folder it's the stored auth. The merged type and credentials are then applied to it like
 * postman-collection does: upserted into its params of that type (`RequestAuth#use`) when it exists and
 * there are params, otherwise set on a cleared (or new) auth (`authorizeUsing`).
 * @param {V3Auth | undefined} latestAuth - The specification-generated auth
 * @param {V3Auth | undefined} storedAuth - The stored auth
 * @param {V3Auth | undefined} currentAuth - The auth the result is applied to
 * @returns {V3Auth | undefined} The merged auth
 */
export function mergeAuth(
  latestAuth: V3Auth | undefined,
  storedAuth: V3Auth | undefined,
  currentAuth: V3Auth | undefined
): V3Auth | undefined {
  const toApply = authToApply(latestAuth, storedAuth);

  if (!toApply) {
    // Applied as is; it is still the stored credential set when the type is unchanged
    return currentAuth && storedAuth?.id !== undefined && currentAuth.type === storedAuth.type
      ? { ...currentAuth, id: storedAuth.id }
      : currentAuth;
  }

  const { type, params } = toApply;

  if (currentAuth && params) {
    return buildAuth(type, assimilateParams(paramsOfType(currentAuth, type) ?? [], params), currentAuth, storedAuth);
  }

  // A cleared auth of the type, then the params (if any)
  return buildAuth(type, assimilateParams([], params ?? []), currentAuth, storedAuth);
}

/**
 * The active auth of a collection or folder, which stores one auth or an array of them.
 * @param {unknown} auth - The stored `auth` field
 * @returns {V3Auth | undefined} The active auth
 */
export function getActiveAuth(auth: unknown): V3Auth | undefined {
  const active = Array.isArray(auth) ? auth[0] : auth;

  return isRecord(active) && typeof active.type === 'string' ? (active as V3Auth) : undefined;
}

/**
 * Writes an active auth back in the shape the stored `auth` field has. A stored array is a list of credential
 * sets selected by rule, each needing an id and a name, so the active entry keeps the stored entry's (the slot
 * is the same credential set, whatever its type) and the other entries stay. Otherwise it's one auth object.
 * @param {V3Auth} auth - The active auth
 * @param {unknown} storedField - The stored `auth` field
 * @returns {unknown} The `auth` field
 */
export function withActiveAuth(auth: V3Auth, storedField: unknown): unknown {
  if (!Array.isArray(storedField)) {
    return auth;
  }

  const storedEntry = isRecord(storedField[0]) ? storedField[0] : {};

  return [
    {
      ...auth,
      ...(auth.id === undefined && storedEntry.id !== undefined && { id: storedEntry.id }),
      ...(auth.name === undefined && storedEntry.name !== undefined && { name: storedEntry.name })
    },
    ...storedField.slice(1)
  ];
}
