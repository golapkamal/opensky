// Durable secret storage. On Windows, secrets go to Windows Credential Manager
// (generic credentials owned by the current user). Elsewhere, or when
// Credential Manager is unavailable, they are sealed with Electron safeStorage.
// Saved configuration only ever holds a reference such as "wcred:Opensky/credential/<uuid>".
const { randomUUID } = require("node:crypto");

const winPrefix = "wcred:";
const safePrefix = "safe:";
const targetPattern = /^Opensky\/credential\/[0-9a-f-]{36}$/i;

function loadWinCred(loader = require, platform = process.platform) {
  if (platform !== "win32") return null;
  let ffi, advapi;
  try {
    ffi = loader("koffi");
    advapi = ffi.load("advapi32.dll");
  } catch {
    return null;
  }
  try {
    const CREDENTIALW = ffi.struct("CREDENTIALW", {
      Flags: "uint32",
      Type: "uint32",
      TargetName: "str16",
      Comment: "str16",
      LastWritten: "uint64",
      CredentialBlobSize: "uint32",
      CredentialBlob: "void *",
      Persist: "uint32",
      AttributeCount: "uint32",
      Attributes: "void *",
      TargetAlias: "str16",
      UserName: "str16",
    });
    const CredWriteW = advapi.func("int CredWriteW(CREDENTIALW *, uint32)");
    const CredReadW = advapi.func(
      "int CredReadW(const str16, uint32, uint32, _Out_ void **)",
    );
    const CredDeleteW = advapi.func(
      "int CredDeleteW(const str16, uint32, uint32)",
    );
    const CredFree = advapi.func("void CredFree(void *)");
    // CRED_TYPE_GENERIC = 1, CRED_PERSIST_LOCAL_MACHINE = 2.
    return {
      write(target, secret) {
        if (
          !targetPattern.test(target) ||
          typeof secret !== "string" ||
          !secret
        )
          return false;
        const blob = Buffer.from(secret, "utf16le");
        const credential = {
          Flags: 0,
          Type: 1,
          TargetName: target,
          Comment: "Opensky API key",
          Persist: 2,
          CredentialBlobSize: blob.length,
          CredentialBlob: blob,
        };
        return CredWriteW(credential, 0) === 1;
      },
      read(target) {
        if (!targetPattern.test(target)) return "";
        const out = [null];
        if (CredReadW(target, 1, 0, out) !== 1 || !out[0]) return "";
        try {
          const credential = ffi.decode(out[0], CREDENTIALW);
          const size = credential.CredentialBlobSize;
          if (!size || size > 65536 || !credential.CredentialBlob) return "";
          // koffi.view() needs external buffers, which Electron does not allow.
          return Buffer.from(
            ffi.decode(credential.CredentialBlob, "uint8", size),
          ).toString("utf16le");
        } catch {
          return "";
        } finally {
          CredFree(out[0]);
        }
      },
      remove(target) {
        if (!targetPattern.test(target)) return;
        // CredDeleteW returns false when the credential is already gone.
        CredDeleteW(target, 1, 0);
      },
    };
  } catch {
    return null;
  }
}

class CredentialStore {
  constructor({
    safeStorage,
    winCred = loadWinCred(),
    platform = process.platform,
  } = {}) {
    this.safeStorage = safeStorage;
    this.winCred = platform === "win32" && winCred ? winCred : null;
    this.platform = platform;
  }
  hasSafeStorage() {
    const storage = this.safeStorage;
    if (!storage?.isEncryptionAvailable?.()) return false;
    if (
      typeof storage.getSelectedStorageBackend === "function" &&
      storage.getSelectedStorageBackend() === "basic_text"
    )
      return false;
    return true;
  }
  get backend() {
    if (this.winCred) return "wincred";
    if (this.hasSafeStorage()) return "safeStorage";
    return "unavailable";
  }
  get available() {
    return this.backend !== "unavailable";
  }
  seal(secret) {
    if (typeof secret !== "string" || !secret) throw Error("Enter an API key.");
    if (this.winCred) {
      const target = "Opensky/credential/" + randomUUID();
      if (!this.winCred.write(target, secret))
        throw Error(
          "Windows Credential Manager could not save this key. Try again.",
        );
      return winPrefix + target;
    }
    if (this.hasSafeStorage()) {
      try {
        return (
          safePrefix + this.safeStorage.encryptString(secret).toString("base64")
        );
      } catch {
        // Do not surface the underlying error, which could quote key material.
      }
    }
    throw Error("The system key store is unavailable on this computer.");
  }
  // Accepts the tokens we write and legacy base64 safeStorage values.
  unseal(token) {
    if (typeof token !== "string" || !token) return "";
    if (!token.startsWith(winPrefix) && !token.startsWith(safePrefix)) {
      // Saved preferences carry the sealed token base64-encoded.
      const decoded = Buffer.from(token, "base64").toString("utf8");
      if (decoded.startsWith(winPrefix + "Opensky/")) token = decoded;
    }
    if (token.startsWith(winPrefix)) {
      const target = token.slice(winPrefix.length);
      if (!this.winCred || !targetPattern.test(target)) return "";
      return this.winCred.read(target);
    }
    if (token.startsWith(safePrefix)) token = token.slice(safePrefix.length);
    try {
      return (
        this.safeStorage?.decryptString(Buffer.from(token, "base64")) ?? ""
      );
    } catch {
      return "";
    }
  }
  remove(token) {
    if (typeof token !== "string" || !token.startsWith(winPrefix)) return;
    const target = token.slice(winPrefix.length);
    if (this.winCred && targetPattern.test(target)) this.winCred.remove(target);
  }
  // Adapter matching the safeStorage shape providers.saveConfig/readKey expect.
  get storage() {
    const self = this;
    return {
      isEncryptionAvailable: () => self.available,
      getSelectedStorageBackend: () =>
        self.winCred
          ? "wincred"
          : (self.safeStorage?.getSelectedStorageBackend?.() ?? "unknown"),
      encryptString: (secret) => Buffer.from(self.seal(secret), "utf8"),
      decryptString: (buffer) =>
        self.unseal(Buffer.from(buffer).toString("utf8")),
      remove: (saved) => {
        try {
          self.remove(Buffer.from(saved, "base64").toString("utf8"));
        } catch {
          // A malformed reference has nothing to delete.
        }
      },
    };
  }
}

module.exports = { CredentialStore, loadWinCred, targetPattern };
