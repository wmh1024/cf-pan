/**
 * 139 Mail (mail.10086.cn) login → 139 Cloud authorization, ported from OpenList drivers/139/util.go:
 * step 1 password login (optionally SMS verification), step 2 artifact exchange, step 3 SSO third-party login.
 */
import { DriverError, fromHex, sha1Hex, type DriverContext } from "@cf-pan/sdk";
import { aesEcbDecrypt, b64, decryptPayload, encryptPayload, rsaEncryptPkcs1 } from "./crypto";

export const KEY_HEX_1 = "73634235495062495331515373756c734e7253306c673d3d";
const KEY_HEX_2 = "7150714477323633586746674c337538";
const MAIL_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnsOHTFtwW5rq/8gGhPlM5Z3RPdeN/d+FYIHb5JmcfBOCozXuT8c+0anvxtkjzghixwNlnmBuhN8OYfS789YuH/qReQbHC7OdlisLildNWPHRNUYcPa0W3lXSG3+81CXK7FDXPvXo5ubw2GqVbIsccMarI1dyfXdi4ITiCXvmM9wYBdUs9yXtoorhlpyYUI2GV8HNsQjWK9P5QZHT3ox5Qy+mjRmvv6RUFJLPOMkOS/pGZ0DwC1ypFZBxstW0/ftVupdOmGWvW7J2/e3dq3A/UvIkC4YUY/diL1wighJx1G9MiRROISjNMvNyUDSTqPJy516+l3sgHEbc067QIJx2NQIDAQAB";
const MAIL_PASSWORD_URL = "https://mail.10086.cn/Login/Login.ashx";
const MAIL_SMS_URL = "https://mail.10086.cn/s";

export interface LoginConfig {
  authorization: string;
  username: string;
  password: string;
  smsCode: string;
  mailCookies: string;
  userDomainId: string;
}

// ---- cookie helpers (cookie header "a=b;c=d") ----

function parseCookies(raw: string): [string, string][] {
  const out: [string, string][] = [];
  for (const part of (raw || "").split(";")) {
    const p = part.trim();
    const i = p.indexOf("=");
    if (i <= 0) continue;
    out.push([p.slice(0, i).trim(), p.slice(i + 1).trim()]);
  }
  return out;
}

function mergeCookies(existing: string, res: Response): string {
  const jar = parseCookies(existing);
  for (const sc of res.headers.getSetCookie()) {
    const [pair] = sc.split(";");
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    const hit = jar.find((c) => c[0] === name);
    if (hit) hit[1] = value;
    else jar.push([name, value]);
  }
  return jar.map(([k, v]) => `${k}=${v}`).join(";");
}

const cookieValue = (raw: string, ...names: string[]) => parseCookies(raw).find((c) => names.includes(c[0]))?.[1] ?? "";

export function hasCookiePair(raw: string): boolean {
  return parseCookies(raw).some(([k, v]) => k !== "" && v !== "");
}

// ---- mail response helpers ----

interface MailResp {
  code: string;
  summary: string;
  loginSuccessUrl: string;
}

function parseMailResp(body: string): MailResp {
  try {
    const j = JSON.parse(body);
    const r = { code: j?.code ?? "", summary: j?.summary ?? "", loginSuccessUrl: j?.var?.loginSuccessUrl ?? "" };
    if (r.code || r.summary || r.loginSuccessUrl) return r;
  } catch {}
  const grab = (k: string) => new RegExp(`['"]?${k}['"]?\\s*:\\s*['"]([^'"]+)`).exec(body)?.[1] ?? "";
  return { code: grab("code"), summary: grab("summary"), loginSuccessUrl: grab("loginSuccessUrl") };
}

function smsScene(risk: string): number | undefined {
  return ({ PML401010062: 2, MW0016: 4, S025: 1, S035: 1 } as Record<string, number>)[risk];
}

const xmlEscape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&#34;").replace(/'/g, "&#39;").replace(/\t/g, "&#x9;").replace(/\n/g, "&#xA;").replace(/\r/g, "&#xD;");
const xmlField = (name: string, value: string) => `<string name="${xmlEscape(name)}">${xmlEscape(value)}</string>`;

const mailXmlHeaders = (cookie: string) => ({
  Cookie: cookie,
  "Content-Type": "application/xml; charset=utf-8",
  "User-Agent": "okhttp/4.12.0",
});

const sidFromUrl = (u: string) => {
  try {
    return new URL(u, "https://mail.10086.cn/").searchParams.get("sid") ?? "";
  } catch {
    return "";
  }
};

/** POST to the 139 encrypted endpoints (AES-CBC with a random IV prefix), returning decrypted text. */
export async function encryptedRequest(f: typeof fetch, url: string, body: unknown, headers: Record<string, string>, keyHex: string): Promise<string> {
  const key = fromHex(keyHex);
  const res = await f(url, { method: "POST", headers, body: await encryptPayload(JSON.stringify(body), key) });
  const text = await res.text();
  if (res.status !== 200) throw new DriverError("UPSTREAM", `encrypted request failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  try {
    return await decryptPayload(text, key);
  } catch (e) {
    throw new DriverError("UPSTREAM", `encrypted response could not be decrypted: ${(e as Error).message}`);
  }
}

export function mailLogin(ctx: DriverContext<LoginConfig>) {
  const c = ctx.config;
  const f = ctx.fetch;
  let cookies = (c.mailCookies || "").trim();
  const username = () => (c.username || "").trim();

  async function sendSms(risk: string) {
    const scene = smsScene(risk);
    if (scene === undefined) throw new DriverError("UNAUTHORIZED", `139 Mail risk control does not support SMS verification: ${risk}`);
    const loginName = await rsaEncryptPkcs1(MAIL_PUBLIC_KEY, new TextEncoder().encode(username()));
    const body =
      "<object>" +
      [
        ["loginName", loginName], ["fv", "4"], ["clientId", "1003"], ["eMode", "1"], ["loginFailureUrl", ""],
        ["loginSuccessUrl", ""], ["verifyCode", ""], ["version", "1.0"], ["scene", String(scene)],
      ].map(([k, v]) => xmlField(k, v)).join("") +
      "</object>";
    const res = await f(`${MAIL_SMS_URL}?func=${encodeURIComponent("login:sendSmsCodeByScene")}&cguid=${Date.now()}`, {
      method: "POST",
      headers: mailXmlHeaders(cookies),
      body,
    });
    cookies = mergeCookies(cookies, res);
    const r = parseMailResp(await res.text());
    if (r.code === "S_OK") return;
    if (r.code === "PML401010021" || r.code === "PML401010022")
      throw new DriverError("UNAUTHORIZED", `139 Mail requires picture verification before SMS can be sent: ${r.code}`);
    if (r.code === "PML404010001") throw new DriverError("RATE_LIMITED", "139 Mail SMS verification code was requested too frequently");
    if (r.code === "PML401010002") throw new DriverError("UNAUTHORIZED", "139 Mail rejected the SMS verification parameters");
    throw new DriverError("UNAUTHORIZED", `send 139 Mail SMS verification code failed: code=${r.code} summary=${r.summary}`);
  }

  async function verifySms(risk: string): Promise<string> {
    const loginName = await rsaEncryptPkcs1(MAIL_PUBLIC_KEY, new TextEncoder().encode(username()));
    const fields: [string, string][] = [
      ["clientId", "1003"], ["version", "4"], ["loginType", "0"], ["authType", "2"], ["loginName", loginName], ["eMode", "1"],
      ["loginPassword", await sha1Hex("fetion.com.cn:" + c.smsCode)], ["createAutoLoginSecretKey", "1"], ["verifyCode", ""],
      ["verifyAgentId", ""], ["reqFrom", "3"], ["needWCookie", "1"],
    ];
    if (risk === "MW0016") fields.push(["pwdType", "1"]);
    const res = await f(`${MAIL_SMS_URL}?func=${encodeURIComponent("/login/inlogin.action")}&cguid=${Date.now()}`, {
      method: "POST",
      headers: mailXmlHeaders(cookies),
      body: "<object>" + fields.map(([k, v]) => xmlField(k, v)).join("") + "</object>",
    });
    cookies = mergeCookies(cookies, res);
    const r = parseMailResp(await res.text());
    if (r.code !== "S_OK") throw new DriverError("UNAUTHORIZED", `verify 139 Mail SMS code failed: code=${r.code} summary=${r.summary}`);
    const sid = (r.loginSuccessUrl && sidFromUrl(r.loginSuccessUrl)) || cookieValue(cookies, "Os_SSo_Sid", "sid");
    if (!sid) throw new DriverError("UNAUTHORIZED", "139 Mail SMS verification succeeded but did not return sid");
    return sid;
  }

  /** Step 1: returns sid, or throws after sending an SMS code (cookies are persisted then). */
  async function step1(): Promise<{ sid: string; smsUsed: boolean }> {
    const cguid = String(Date.now());
    const form = new URLSearchParams({
      UserName: username(),
      passOld: "",
      auto: "on",
      Password: await sha1Hex(`fetion.com.cn:${c.password}`),
      webIndexPagePwdLogin: "1",
      pwdType: "1",
      clientId: "1003",
      authType: "2",
    });
    const res = await f(MAIL_PASSWORD_URL, {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7",
        "accept-language": "zh-CN,zh;q=0.9,zh-TW;q=0.8,en-US;q=0.7,en;q=0.6,en-GB;q=0.5",
        "cache-control": "max-age=0",
        "content-type": "application/x-www-form-urlencoded",
        dnt: "1",
        origin: "https://mail.10086.cn",
        priority: "u=0, i",
        referer: `https://mail.10086.cn/default.html?&s=1&v=0&u=${b64(username())}&m=1&ec=S001&resource=indexLogin&clientid=1003&auto=on&cguid=${cguid}&mtime=45`,
        "sec-ch-ua": '"Microsoft Edge";v="141", "Not?A_Brand";v="8", "Chromium";v="141"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
        "sec-fetch-dest": "document",
        "sec-fetch-mode": "navigate",
        "sec-fetch-site": "same-origin",
        "sec-fetch-user": "?1",
        "upgrade-insecure-requests": "1",
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0",
        Cookie: cookies,
      },
      body: form.toString(),
    });
    await res.body?.cancel();
    const responseCookies = mergeCookies("", res);
    cookies = mergeCookies(cookies, res);
    let sid = "";
    const location = res.headers.get("location") ?? "";
    if (location) {
      let risk = "";
      try {
        risk = new URL(location, MAIL_PASSWORD_URL).searchParams.get("ec") ?? "";
      } catch {}
      if (risk) {
        if (smsScene(risk) === undefined) throw new DriverError("UNAUTHORIZED", `139 Mail risk control triggered: ${risk}`);
        if (!(c.smsCode || "").trim()) {
          await sendSms(risk);
          await ctx.saveConfig({ mailCookies: cookies });
          throw new DriverError("UNAUTHORIZED", "139 Mail SMS verification code sent; fill the SMS code field and save the storage again");
        }
        return { sid: await verifySms(risk), smsUsed: true };
      }
      sid = sidFromUrl(location);
    }
    sid ||= cookieValue(responseCookies, "Os_SSo_Sid", "sid");
    if (!sid) throw new DriverError("UNAUTHORIZED", "failed to extract sid from 139 Mail login response");
    return { sid, smsUsed: false };
  }

  /** Step 2: sid + RMKEY cookie → artifact (dycpwd). */
  async function step2(sid: string): Promise<string> {
    const rmkey = cookieValue(cookies, "RMKEY");
    if (!rmkey) throw new DriverError("UNAUTHORIZED", "RMKEY not found in mail cookies");
    const res = await f(
      `https://smsrebuild1.mail.10086.cn/setting/s?func=${encodeURIComponent("umc:getArtifact")}&sid=${sid}&cguid=${Date.now()}`,
      { method: "POST", headers: { Cookie: `RMKEY=${rmkey}`, "Content-Type": "text/xml; charset=utf-8", "User-Agent": "okhttp/4.12.0" } },
    );
    let artifact = "";
    try {
      artifact = JSON.parse(await res.text())?.var?.artifact ?? "";
    } catch {}
    if (!artifact) throw new DriverError("UNAUTHORIZED", "failed to extract artifact from 139 Mail exchange response");
    return String(artifact);
  }

  /** Step 3: artifact → 139 Cloud authorization (base64 "pc:account:token") + user domain id. */
  async function step3(dycpwd: string): Promise<{ authorization: string; userDomainId: string }> {
    const layer1 = await encryptedRequest(
      f,
      "https://user-njs.yun.139.com/user/thirdlogin",
      {
        clientkey_decrypt: "l3TryM&Q+X7@dzwk)qP",
        clienttype: "886",
        cpid: "507",
        dycpwd,
        extInfo: { ifOpenAccount: "0" },
        loginMode: "0",
        msisdn: username(),
        pintype: "13",
        secinfo: (await sha1Hex(`fetion.com.cn:${dycpwd}`)).toUpperCase(),
        version: "20250901",
      },
      {
        "hcy-cool-flag": "1",
        "x-huawei-channelSrc": "10246600",
        "x-sdk-channelSrc": "",
        "x-MM-Source": "0",
        "x-UserAgent": "android|23116PN5BC|android15|1.2.6|||1440x3200|10246600",
        "x-DeviceInfo": "4|127.0.0.1|5|1.2.6|Xiaomi|23116PN5BC||02-00-00-00-00-00|android 15|1440x3200|android|||",
        "Content-Type": "text/plain;charset=UTF-8",
        "User-Agent": "okhttp/3.12.2",
      },
      KEY_HEX_1,
    );
    let hexInner = "";
    try {
      hexInner = String(JSON.parse(layer1)?.data ?? "");
    } catch {}
    if (!hexInner) throw new DriverError("UNAUTHORIZED", "139 SSO login: missing data field in response");
    let final: { authToken?: string; account?: string; userDomainId?: string | number };
    try {
      final = JSON.parse(new TextDecoder().decode(await aesEcbDecrypt(fromHex(hexInner), fromHex(KEY_HEX_2))));
    } catch (e) {
      throw new DriverError("UNAUTHORIZED", `139 SSO login: layer-2 decrypt failed: ${(e as Error).message}`);
    }
    if (!final.authToken) throw new DriverError("UNAUTHORIZED", "139 SSO login: no authToken in response");
    if (!final.account || !final.userDomainId) throw new DriverError("UNAUTHORIZED", "139 SSO login: no account or userDomainId in response");
    return { authorization: b64(`pc:${final.account}:${final.authToken}`), userDomainId: String(final.userDomainId) };
  }

  async function save(r: { authorization: string; userDomainId: string }, extra: Partial<LoginConfig> = {}) {
    await ctx.saveConfig({ authorization: r.authorization, userDomainId: r.userDomainId, mailCookies: cookies, ...extra });
  }

  return {
    async loginWithPassword(): Promise<void> {
      if (!username() || !c.password) throw new DriverError("UNAUTHORIZED", "username or password is empty");
      const { sid, smsUsed } = await step1();
      const r = await step3(await step2(sid));
      await save(r, smsUsed ? { smsCode: "" } : {});
    },
    /** Fast login using Os_SSo_Sid + RMKEY from the mail cookies. Returns false on any failure. */
    async tryFastLogin(): Promise<boolean> {
      const sid = cookieValue(cookies, "Os_SSo_Sid");
      if (!sid || !cookieValue(cookies, "RMKEY")) return false;
      try {
        const r = await step3(await step2(sid));
        await save(r);
        return true;
      } catch (e) {
        ctx.log.warn("139: fast login with mail cookies failed:", (e as Error).message);
        return false;
      }
    },
  };
}
