const test = require("node:test");
const assert = require("node:assert/strict");
const { language, translate, translateDocument } = require("../app/i18n");

test("Korean regional variants select Korean and unsupported UI locales fall back to English", () => {
  for (const locale of ["ko", "ko-KR", "ko_KR", "KO-kp"])
    assert.equal(language(locale), "ko");
  for (const locale of ["en", "ja-JP", "kok", undefined])
    assert.equal(language(locale), "en");
  assert.equal(translate("en", "Start listening"), "Start listening");
  assert.equal(translate("ko", "Start listening"), "듣기 시작");
  assert.equal(translate("ko", "External diagnostic"), "External diagnostic");
});

test("Yodha labels and the copy-response action are localized", () => {
  const html = require("node:fs").readFileSync(
    require.resolve("../app/bar.html"),
    "utf8",
  );
  assert.match(html, /<title>Yodha<\/title>/);
  assert.match(html, /id="copyAnswer"/);
  for (const [locale, welcome, settings, show, quit, copy, copied] of [
    [
      "en",
      "Welcome to Yodha",
      "Yodha settings",
      "Show Yodha",
      "Quit Yodha",
      "Copy response",
      "Copied",
    ],
    [
      "ko",
      "Yodha에 오신 것을 환영합니다",
      "Yodha 설정",
      "Yodha 열기",
      "Yodha 종료",
      "답변 복사",
      "복사됨",
    ],
    [
      "zh-Hans",
      "欢迎使用 Yodha",
      "Yodha 设置",
      "显示 Yodha",
      "退出 Yodha",
      "复制回复",
      "已复制",
    ],
    [
      "zh-Hant",
      "歡迎使用 Yodha",
      "Yodha 設定",
      "顯示 Yodha",
      "結束 Yodha",
      "複製回覆",
      "已複製",
    ],
  ]) {
    assert.equal(translate(locale, "Welcome to Yodha"), welcome);
    assert.equal(translate(locale, "Yodha settings"), settings);
    assert.equal(translate(locale, "Show Yodha"), show);
    assert.equal(translate(locale, "Quit Yodha"), quit);
    assert.equal(translate(locale, "Copy response"), copy);
    assert.equal(translate(locale, "Copied"), copied);
  }
});

test("the approval reset notice uses the localized Settings option", () => {
  const html = require("node:fs").readFileSync(
    require.resolve("../app/bar.html"),
    "utf8",
  );
  const label = html.match(/<option value="all">([^<]+)<\/option>/)[1];
  const notice =
    "Connection changed. Action approval was reset to {mode}. You can change it in Settings.";
  for (const locale of ["en", "ko", "zh-Hans", "zh-Hant"]) {
    const mode = translate(locale, label);
    const message = translate(locale, notice, { mode });
    assert.ok(message.includes(mode));
    if (locale !== "en") {
      assert.notEqual(mode, label);
      assert.notEqual(message, translate("en", notice, { mode }));
    }
  }
});

test("Chinese UI honors the script before the region and survives a second lookup", () => {
  for (const locale of [
    "zh",
    "zh-CN",
    "zh_SG",
    "zh-MY",
    "ZH-hans-TW",
    "zh-Hans-HK",
  ])
    assert.equal(language(locale), "zh-Hans");
  for (const locale of ["zh-TW", "zh_hk", "ZH-MO", "zh_Hant_CN", "zh-Hant-TW"])
    assert.equal(language(locale), "zh-Hant");
  for (const locale of ["zh-Hans", "zh-Hant"])
    assert.equal(language(language(locale)), locale);
  for (const locale of ["zhx", "en-ZH", "en-HK", "ja-TW", null])
    assert.equal(language(locale), "en");
});

test("Chinese privacy and review prompts preserve recipients, consent and diagnostics", () => {
  const notice =
    "Opening Yodha will stream your mic and primary screen to {provider} until you stop. API charges may apply.";
  for (const [locale, privacy, allow] of [
    [
      "zh-Hans",
      /麦克风音频和主屏幕画面.*OpenRouter 和 Google.*直到你停止聆听.*API 费用/,
      "仅允许一次",
    ],
    [
      "zh-Hant",
      /麥克風音訊和主螢幕畫面.*OpenRouter 和 Google.*直到你停止聆聽.*API 費用/,
      "僅允許一次",
    ],
  ]) {
    const provider = translate(locale, "OpenRouter and Google");
    assert.match(translate(locale, notice, { provider }), privacy);
    assert.equal(translate(locale, "Allow once"), allow);
    assert.match(
      translate(locale, "{permission} access failed. {error}", {
        permission: translate(locale, "Screen"),
        error: "NotAllowedError {provider}",
      }),
      /NotAllowedError \{provider\}$/,
    );
    assert.equal(
      translate(locale, "External diagnostic"),
      "External diagnostic",
    );
  }
});

test("the action approval warning covers the risks in every UI language", () => {
  const html = require("node:fs").readFileSync(
    require.resolve("../app/bar.html"),
    "utf8",
  );
  const warning = html
    .match(/<p id="reviewHint">([^<]+)<\/p>/)[1]
    .trim()
    .replace(/\s+/g, " ");
  for (const [locale, risks] of [
    [
      "en",
      /type.*keyboard shortcuts.*record your screen.*clipboard.*Numbered selections/,
    ],
    ["ko", /텍스트.*단축키.*녹화.*클립보드.*번호/],
    ["zh-Hans", /输入.*快捷键.*录制.*剪贴板.*编号/],
    ["zh-Hant", /輸入.*快速鍵.*錄製.*剪貼簿.*編號/],
  ]) {
    const text = translate(locale, warning);
    assert.match(text, risks, locale);
    assert(text.includes(translate(locale, "Ask for clicks only")), locale);
    assert(text.includes(translate(locale, "Never ask")), locale);
  }
});

test("provider notices preserve dynamic values and privacy details", () => {
  const notice =
    "Opening Yodha will stream your mic and primary screen to {provider} until you stop. API charges may apply.";
  assert.equal(
    translate("en", notice, { provider: "Google" }),
    "Opening Yodha will stream your mic and primary screen to Google until you stop. API charges may apply.",
  );
  const ko = translate("ko", notice, { provider: "OpenRouter와 Google" });
  assert.match(ko, /중지할 때까지 마이크 음성과 주 화면/);
  assert.match(ko, /OpenRouter와 Google/);
  assert.match(ko, /API 요금/);
});

test("static localization updates text and ARIA, but not option values or scripts", () => {
  const label = { parentElement: { closest: () => null } };
  const script = { data: "Stop", parentElement: { closest: () => true } };
  const attrs = new Map([["value", "Settings"]]);
  const element = {
    hasAttribute: (name) => attrs.has(name),
    setAttribute: (name, value) => attrs.set(name, value),
    getAttribute: (name) => attrs.get(name),
  };
  const doc = {
    documentElement: {},
    body: {},
    createTreeWalker: () => {
      const nodes = [label, script];
      return { nextNode: () => nodes.shift() };
    },
    querySelectorAll: () => [element],
  };
  for (const [locale, settings, voice] of [
    ["ko", "설정", "음성 시작"],
    ["zh-Hans", "设置", "启动语音"],
    ["zh-Hant", "設定", "啟動語音"],
  ]) {
    label.data = "  Settings\n";
    attrs.set("aria-label", "Start voice");
    attrs.set("title", "Settings");
    attrs.set("placeholder", "Settings");
    translateDocument(doc, locale);
    assert.equal(doc.documentElement.lang, locale);
    assert.equal(label.data, settings);
    assert.equal(script.data, "Stop");
    assert.equal(attrs.get("aria-label"), voice);
    assert.equal(attrs.get("title"), settings);
    assert.equal(attrs.get("placeholder"), settings);
    assert.equal(attrs.get("value"), "Settings");
  }
});

test("launch-at-login preferences are localized without changing the English copy", () => {
  const html = require("node:fs").readFileSync(
    require.resolve("../app/bar.html"),
    "utf8",
  );
  const labels = [
    /<label\b[^>]*\bfor="startAtLogin"[^>]*>([^<]+)<input/,
    /<p id="loginHint">([^<]+)<\/p>/,
    /<p id="loginUnavailable" hidden>([^<]+)<\/p>/,
  ].map((pattern) => html.match(pattern)[1].trim().replace(/\s+/g, " "));
  const expected = {
    en: [
      "Start Yodha at login",
      "Opens quietly in the tray with the shortcut ready. The microphone and screen stay off until you ask. Quit closes Yodha until the next login or launch.",
      "Available in the installed app. Use an OS launcher shortcut to open Yodha from a closed state.",
    ],
    ko: [
      "로그인할 때 Yodha 시작",
      "Yodha가 트레이에서 조용히 시작되며 단축키를 바로 사용할 수 있습니다. 사용자가 요청하기 전에는 마이크와 화면 공유가 꺼져 있습니다. 종료하면 다음에 로그인하거나 앱을 실행할 때까지 Yodha가 닫혀 있습니다.",
      "설치된 앱에서 사용할 수 있습니다. Yodha가 종료된 상태에서는 운영체제의 앱 실행 바로가기로 열 수 있습니다.",
    ],
    "zh-Hans": [
      "登录系统时启动 Yodha",
      "Yodha 会在系统托盘中静默启动，快捷键可立即使用。麦克风和屏幕共享在你主动发起请求前保持关闭。退出后，Yodha 会保持关闭，直到下次登录或手动启动。",
      "仅已安装的应用支持此选项。Yodha 已退出时，可以通过操作系统的启动快捷方式重新打开。",
    ],
    "zh-Hant": [
      "登入系統時啟動 Yodha",
      "Yodha 會在系統匣中靜默啟動，快速鍵可立即使用。麥克風與螢幕分享在你主動提出請求前保持關閉。結束程式後，Yodha 會保持關閉，直到下次登入或手動啟動。",
      "僅已安裝的應用程式支援此選項。Yodha 已結束時，可以透過作業系統的啟動捷徑重新開啟。",
    ],
  };
  for (const [locale, copy] of Object.entries(expected))
    assert.deepEqual(
      labels.map((label) => translate(locale, label)),
      copy,
      locale,
    );
});

test("preferences, update, overlay and permission copy consistently name Yodha", () => {
  const fs = require("node:fs");
  const bar = fs.readFileSync(require.resolve("../app/bar.html"), "utf8");
  assert.match(bar, /<label>Show Yodha<\/label>/);
  const preferences = [
    "Show Yodha",
    "Choose Controller for stick drift. Larger movements still pause Yodha. Changes apply immediately.",
    "Yodha checks targets locally. This also sends active window labels and positions with screen requests. Labels may include private text you can’t see.",
    "How should Yodha work with you?",
    "While working, Yodha moves to the tray. Use the shortcut to bring it back, or choose Stop from the tray.",
  ];
  const surfaces = [
    "Yodha updates",
    "Yodha is up to date",
    "Yodha {version} is available",
    "Yodha {version} is ready",
    "Downloading Yodha {version}…",
    "Turn on Yodha in System Settings → Privacy & Security → Microphone. Then quit and reopen Yodha.",
  ];
  for (const file of ["../app/overlay.html", "../app/controls/review.html"])
    assert.match(
      fs.readFileSync(require.resolve(file), "utf8"),
      /<title>Yodha/,
    );
  for (const locale of ["en", "ko", "zh-Hans", "zh-Hant"]) {
    for (const key of [...preferences, ...surfaces]) {
      const copy = translate(locale, key);
      assert.match(copy, /Yodha/, `${locale}: ${key}`);
      assert.doesNotMatch(copy, /Opensky/, `${locale}: ${key}`);
    }
  }
});
