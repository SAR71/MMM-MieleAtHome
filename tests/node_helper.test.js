const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const https = require("node:https");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { afterEach, beforeEach, test } = require("node:test");

// MagicMirror provides these two modules at runtime.
const logs = [];
const stubs = {
    node_helper: { create: (definition) => definition },
    logger: { log: (message) => logs.push(message), error: (message) => logs.push(message) }
};
const originalLoad = Module._load;
Module._load = function (request, ...args) {
    return stubs[request] || originalLoad.call(this, request, ...args);
};
const definition = require("../node_helper.js");

const LEGACY = { authMode: "legacy", client_ID: "id", client_Secret: "secret", userName: "user", password: "pass" };
const OAUTH = { authMode: "authorization_code", client_ID: "id", client_Secret: "secret", redirectUri: "https://example.com" };
const EXPIRED = { access_token: "old", refresh_token: "r1", expires_at: 1 };

let dir;
let helper;
let sent;

function createHelper(config, storedToken) {
    helper = { ...definition, name: "MMM-MieleAtHome", sendSocketNotification: (name, payload) => sent.push({ name, payload }) };
    helper.start();
    helper.config = { ...config, tokenFile: path.join(dir, "token.json") };
    helper.startDevicePolling = () => {};
    if (storedToken) {
        fs.writeFileSync(helper.config.tokenFile, JSON.stringify(storedToken));
    }
    return helper;
}

function failure(flag, message = "invalid_grant") {
    return Object.assign(new Error(message), { [flag]: true });
}

function unauthorized() {
    return Object.assign(new Error("HTTP 401"), { statusCode: 401 });
}

function washer(status) {
    return { 1: { ident: { type: { value_raw: 1 } }, state: { status } } };
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "miele-"));
    sent = [];
    logs.length = 0;
});

afterEach(() => {
    helper.stop();
    fs.rmSync(dir, { recursive: true });
});

test("the debug log contains no credentials", () => {
    createHelper(LEGACY).initializeAuth = () => {};
    helper.socketNotificationReceived("SET_CONFIG", { ...LEGACY, userName: "me@example.com", password: "pw-1", client_Secret: "cs-1", client_ID: "ci-1", authorizationCode: "ac-1", debug: true });
    const text = logs.join("\n");
    assert.match(text, /config set to/);
    assert.doesNotMatch(text, /me@example|pw-1|cs-1|ci-1|ac-1/);
    assert.equal(helper.config.password, "pw-1");
});

test("status codes decide state and color, whatever the language", () => {
    createHelper(LEGACY);
    const expected = [[1, false, "idle"], [5, true, "running"], [6, true, "paused"], [7, true, "unknown"], [8, true, "error"], [255, false, "idle"]];
    for (const [code, isOn, statusClass] of expected) {
        const [device] = helper.normalizeDevices(washer({ value_raw: code, value_localized: "x" }));
        assert.deepEqual([device.isOn, device.statusClass], [isOn, statusClass], "code " + code);
    }
});

test("status text is used when there is no status code", () => {
    createHelper(LEGACY);
    const expected = [["Pause", true, "paused"], ["In Betrieb", true, "running"], ["Aus", false, "idle"], ["Off", false, "idle"]];
    for (const [text, isOn, statusClass] of expected) {
        const [device] = helper.normalizeDevices(washer({ value_localized: text }));
        assert.deepEqual([device.isOn, device.statusClass], [isOn, statusClass], text);
    }
});

test("a missing status code is not treated as code 0", () => {
    createHelper(LEGACY);
    const [device] = helper.normalizeDevices(washer({ value_localized: "Aus" }));
    assert.equal(device.statusRaw, null);
    assert.equal(device.isActive, false);
});

test("idle appliances are neither on nor active", () => {
    createHelper(LEGACY);
    const [device] = helper.normalizeDevices(washer({ value_raw: 10, value_localized: "x" }));
    assert.deepEqual([device.isOn, device.isActive, device.statusClass], [false, false, "idle"]);
});

test("the cooktop shows zones and timers but no door", () => {
    createHelper(LEGACY);
    const [device] = helper.normalizeDevices({
        1: {
            ident: { type: { value_raw: 27, value_localized: "Kochfeld" } },
            state: { status: { value_raw: 5, value_localized: "In Betrieb" }, plateStep: [{ value_raw: 0 }, { value_raw: 7 }], timers: [[0, 0], [0, 12]], doorState: { value_raw: 1 } }
        }
    });
    assert.deepEqual(device.detailBadges, ["Zone 2 Stufe 7", "Zone 2 Timer 00:12"]);
    assert.equal(device.supports.signalDoor, false);
    assert.equal(device.statusClass, "running");
});

test("a finished program and an open door are recognised", () => {
    createHelper(LEGACY);
    const [device] = helper.normalizeDevices({
        1: {
            ident: { type: { value_raw: 1 } },
            state: { status: { value_raw: 7 }, programPhase: { value_raw: 1, value_localized: "Vorgang beendet" }, signalDoor: true, doorState: { value_raw: 2, value_localized: "offen" } }
        }
    });
    assert.deepEqual([device.isProgramFinished, device.isActive, device.doorOpen], [true, true, true]);
});

test("legacy: a rejected refresh token leads to a password login", async () => {
    createHelper(LEGACY, EXPIRED);
    helper.refreshLegacyAccessToken = async () => { throw failure("isRejected"); };
    helper.requestLegacyPasswordToken = async () => ({ access_token: "new", refresh_token: "r2", expires_in: 3600 });
    await helper.initializeAuth();
    assert.equal(helper.tokenData.access_token, "new");
    assert.deepEqual(sent.map((message) => message.name), ["MIELE_TOKEN_READY"]);
});

test("oauth: a rejected refresh token and a used code lead to the login URL", async () => {
    createHelper({ ...OAUTH, authorizationCode: "used" }, EXPIRED);
    helper.refreshAccessToken = async () => { throw failure("isRejected"); };
    helper.exchangeAuthorizationCode = async () => { throw failure("isRejected"); };
    await helper.initializeAuth();
    assert.equal(sent[0].name, "MIELE_AUTH_REQUIRED");
    assert.match(sent[0].payload.authorizationUrl, /^https:\/\/auth\.domestic\.miele-iot\.com/);
    assert.equal(helper.authRetryTimer, null);
});

test("a temporary error is retried and does not use the password", async () => {
    createHelper(LEGACY, EXPIRED);
    let passwordLogins = 0;
    helper.refreshLegacyAccessToken = async () => { throw failure("isTemporary", "ENOTFOUND"); };
    helper.requestLegacyPasswordToken = async () => { passwordLogins++; };
    await helper.initializeAuth();
    assert.notEqual(helper.authRetryTimer, null);
    assert.equal(passwordLogins, 0);
});

test("a rejected password is not retried", async () => {
    createHelper(LEGACY);
    helper.requestLegacyPasswordToken = async () => { throw failure("isRejected"); };
    await helper.initializeAuth();
    assert.equal(sent[0].name, "MIELE_AUTH_ERROR");
    assert.equal(helper.authRetryTimer, null);
});

test("polling stops when the login is rejected later on", async () => {
    createHelper(LEGACY);
    helper.tokenData = EXPIRED;
    helper.pollTimer = setInterval(() => {}, 60000);
    helper.refreshLegacyAccessToken = async () => { throw failure("isRejected"); };
    helper.requestLegacyPasswordToken = async () => { throw failure("isRejected"); };
    await helper.updateDevices();
    assert.equal(helper.pollTimer, null);
    assert.equal(sent[0].name, "MIELE_AUTH_ERROR");
});

test("an access token rejected early is renewed once", async () => {
    createHelper(LEGACY);
    helper.tokenFile = helper.config.tokenFile;
    helper.tokenData = { access_token: "old", refresh_token: "r1", expires_at: Date.now() + 3600000 };
    const used = [];
    helper.refreshLegacyAccessToken = async () => ({ access_token: "new", expires_in: 3600 });
    helper.getJson = async (url, token) => {
        used.push(token);
        if (token === "old") {
            throw unauthorized();
        }
        return { ok: true };
    };
    assert.deepEqual(await helper.getDevices(), { ok: true });
    assert.deepEqual(used, ["old", "new"]);
    assert.equal(helper.tokenData.refresh_token, "r1");
});

test("tokens that keep being rejected are not renewed on every poll", async () => {
    createHelper(LEGACY);
    helper.tokenFile = helper.config.tokenFile;
    helper.tokenData = { access_token: "t0", refresh_token: "r1", expires_at: Date.now() + 3600000 };
    let refreshes = 0;
    helper.refreshLegacyAccessToken = async () => ({ access_token: "t" + (++refreshes), expires_in: 3600 });
    helper.getJson = async () => { throw unauthorized(); };
    await assert.rejects(helper.getDevices());
    await assert.rejects(helper.getDevices());
    assert.equal(refreshes, 1);
});

test("concurrent requests share one refresh", async () => {
    createHelper(LEGACY);
    helper.tokenFile = helper.config.tokenFile;
    helper.tokenData = EXPIRED;
    let refreshes = 0;
    helper.refreshLegacyAccessToken = async () => ({ access_token: "new" + (++refreshes), expires_in: 3600 });
    await Promise.all([helper.ensureValidAccessToken(), helper.ensureValidAccessToken()]);
    assert.equal(refreshes, 1);
});

test("token errors are classified by HTTP status and network failure", async (t) => {
    createHelper(LEGACY);
    let answer;
    t.mock.method(https, "request", (options, onResponse) => {
        const request = new EventEmitter();
        request.setTimeout = () => {};
        request.write = () => {};
        request.end = () => setImmediate(() => {
            if (!answer.status) {
                request.emit("error", new Error("ENOTFOUND"));
                return;
            }
            const response = new EventEmitter();
            response.statusCode = answer.status;
            onResponse(response);
            response.emit("data", answer.body);
            response.emit("end");
        });
        return request;
    });

    const expected = [
        [{ status: 400, body: "{\"error\":\"invalid_grant\"}" }, "isRejected"],
        [{ status: 401, body: "{}" }, "isRejected"],
        [{ status: 429, body: "{}" }, "isTemporary"],
        [{ status: 503, body: "{}" }, "isTemporary"],
        [{ status: 502, body: "<html>" }, "isTemporary"],
        [{}, "isTemporary"]
    ];
    for (const [response, flag] of expected) {
        answer = response;
        await assert.rejects(helper.requestLegacyPasswordToken(), (error) => error[flag] === true && Boolean(error.isRejected) !== Boolean(error.isTemporary));
    }
});
