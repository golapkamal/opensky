const test = require("node:test");
const assert = require("node:assert/strict");
const {
  CredentialStore,
  loadWinCred,
  targetPattern,
} = require("../app/credential-store");
const { saveConfig, readKey, credentials } = require("../app/providers");

function fakeWinCred() {
  const items = new Map();
  return {
    items,
    write(target, secret) {
      items.set(target, secret);
      return true;
    },
    read(target) {
      return items.get(target) ?? "";
    },
    remove(target) {
      items.delete(target);
    },
  };
}
function fakeStorage() {
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (s) =>
      Buffer.from("dpapi:" + Buffer.from(s).toString("hex")),
    decryptString: (b) => Buffer.from(b.toString().slice(6), "hex").toString(),
  };
}

test("Windows credential store seals, reads and removes keys without config exposure", () => {
  const winCred = fakeWinCred();
  const store = new CredentialStore({
    safeStorage: fakeStorage(),
    winCred,
    platform: "win32",
  });
  assert.equal(store.backend, "wincred");
  const token = store.seal("nvapi-synthetic-secret");
  assert.match(token, /^wcred:Opensky\/credential\/[0-9a-f-]{36}$/);
  assert.equal(winCred.items.size, 1);
  assert.equal(store.unseal(token), "nvapi-synthetic-secret");
  const onDisk = Buffer.from(token, "utf8").toString("base64");
  assert(!onDisk.includes("nvapi-synthetic"));
  assert.equal(store.unseal(onDisk), "nvapi-synthetic-secret");
  store.remove(token);
  assert.equal(winCred.items.size, 0);
  assert.equal(store.unseal(token), "");
});

test("provider save keeps secret material out of saved preferences", () => {
  const winCred = fakeWinCred();
  const store = new CredentialStore({
    safeStorage: fakeStorage(),
    winCred,
    platform: "win32",
  });
  const config = saveConfig(
    {},
    {
      provider: "nvidia",
      model: "meta/llama-3.3-70b-instruct",
      key: "nvapi-synthetic-secret",
      preferences: "",
    },
    store.storage,
    {},
  );
  const saved = JSON.stringify(config);
  assert(!saved.includes("nvapi-synthetic"));
  assert.match(config.nvidiaSecret, /^[A-Za-z0-9+/]+=*$/);
  assert.equal(
    readKey("nvidia", config, store.storage, {}),
    "nvapi-synthetic-secret",
  );
  assert.deepEqual(credentials(config, {}).nvidia, {
    saved: true,
    env: null,
  });
  const next = saveConfig(
    config,
    {
      provider: "nvidia",
      model: "meta/llama-3.3-70b-instruct",
      key: "",
      remove: true,
      preferences: "",
    },
    store.storage,
    {},
  );
  assert.equal(next.nvidiaSecret, undefined);
  assert.equal(winCred.items.size, 0, "removing leaves no dangling credential");
  const first = saveConfig(
    {},
    {
      provider: "nvidia",
      model: "meta/llama-3.3-70b-instruct",
      key: "nvapi-first-secret",
      preferences: "",
    },
    store.storage,
    {},
  );
  const replaced = saveConfig(
    first,
    {
      provider: "nvidia",
      model: "meta/llama-3.3-70b-instruct",
      key: "nvapi-replacement-secret",
      preferences: "",
    },
    store.storage,
    {},
  );
  assert.equal(winCred.items.size, 1);
  assert.equal(
    readKey("nvidia", replaced, store.storage, {}),
    "nvapi-replacement-secret",
  );
  assert.equal(readKey("nvidia", first, store.storage, {}), "");
});

test("fallback storage seals with safeStorage and reads legacy saved values", () => {
  const safe = fakeStorage();
  const store = new CredentialStore({
    safeStorage: safe,
    winCred: null,
    platform: "linux",
  });
  assert.equal(store.backend, "safeStorage");
  const token = store.seal("sk-synthetic");
  assert.match(token, /^safe:/);
  assert.equal(store.unseal(token), "sk-synthetic");
  // Values written by older Opensky versions are plain base64 safeStorage blobs.
  const legacy = safe.encryptString("sk-legacy").toString("base64");
  assert.equal(store.unseal(legacy), "sk-legacy");
  assert.equal(store.unseal("not-a-token"), "");
  assert.equal(store.unseal("wcred:Opensky/credential/../../escape"), "");
});

test("an unavailable key store refuses to seal", () => {
  const store = new CredentialStore({
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "basic_text",
      encryptString: () => Buffer.from("x"),
      decryptString: () => "",
    },
    winCred: null,
    platform: "linux",
  });
  assert.equal(store.available, false);
  assert.throws(() => store.seal("secret"), /key store is unavailable/);
});

test("WinCred reads the secret with koffi.decode (no external buffers in Electron)", () => {
  let blob;
  const ffi = {
    load: () => ({
      func: (decl) => {
        if (decl.startsWith("int CredWriteW"))
          return (credential) => {
            blob = Buffer.from(credential.CredentialBlob);
            return 1;
          };
        if (decl.startsWith("int CredReadW"))
          return (target, type, flags, out) => {
            out[0] = "credential-pointer";
            return 1;
          };
        if (decl.startsWith("void CredFree")) return () => {};
        return () => 0;
      },
    }),
    struct: () => "CREDENTIALW",
    decode: (pointer, type) => {
      if (type === "CREDENTIALW")
        return {
          CredentialBlobSize: blob.length,
          CredentialBlob: "blob-pointer",
        };
      if (type === "uint8" && pointer === "blob-pointer")
        return new Uint8Array(blob);
      throw Error("unexpected decode " + type);
    },
  };
  const winCred = loadWinCred((name) => {
    assert.equal(name, "koffi");
    return ffi;
  }, "win32");
  assert.ok(winCred);
  const target = "Opensky/credential/00000000-0000-4000-8000-000000000001";
  assert.equal(winCred.write(target, "nvapi-fake-secret"), true);
  assert.equal(winCred.read(target), "nvapi-fake-secret");
});

test(
  "real Windows Credential Manager round trip",
  { skip: process.platform !== "win32" },
  () => {
    const winCred = loadWinCred();
    assert(winCred, "koffi WinCred bindings should load on Windows");
    const target =
      "Opensky/credential/00000000-0000-4000-8000-" +
      String(Date.now()).padStart(12, "0").slice(-12);
    try {
      assert.equal(winCred.write(target, "synthetic-credential-check"), true);
      assert.equal(winCred.read(target), "synthetic-credential-check");
      winCred.remove(target);
      assert.equal(winCred.read(target), "");
      assert.equal(winCred.write("Opensky/credential/../../bad", "x"), false);
      assert(targetPattern.test(target));
    } finally {
      winCred.remove(target);
    }
  },
);
