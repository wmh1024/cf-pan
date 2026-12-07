/**
 * ThunderX (迅雷 X, xunleix.com) driver, ported from OpenList's `thunderx` (ThunderX + ThunderXExpert).
 * The expert options are exposed as optional fields whose defaults match the simple driver.
 */
import { defineDriver } from "@cf-pan/sdk";
import { xunleiPlugin, type XlConfig } from "./core";

export default defineDriver<XlConfig>(
  xunleiPlugin({
    variant: "thunderx",
    name: "thunderx",
    displayName: "ThunderX",
    description: "ThunderX cloud drive (xunleix.com).",
    openlist: ["ThunderX", "ThunderXExpert"],
    apiUrl: "https://api-pan.xunleix.com/drive/v1",
    xluserUrl: "https://xluser-ssl.xunleix.com/v1",
    algorithms: [
      "kVy0WbPhiE4v6oxXZ88DvoA3Q",
      "lON/AUoZKj8/nBtcE85mVbkOaVdVa",
      "rLGffQrfBKH0BgwQ33yZofvO3Or",
      "FO6HWqw",
      "GbgvyA2",
      "L1NU9QvIQIH7DTRt",
      "y7llk4Y8WfYflt6",
      "iuDp1WPbV3HRZudZtoXChxH4HNVBX5ZALe",
      "8C28RTXmVcco0",
      "X5Xh",
      "7xe25YUgfGgD0xW3ezFS",
      "",
      "CKCR",
      "8EmDjBo6h3eLaK7U6vU2Qys0NsMx",
      "t2TeZBXKqbdP09Arh9C3",
    ],
    clientId: "ZQL_zwA4qhHcoe_2",
    clientSecret: "Og9Vr1L8Ee6bh0olFxFDRg",
    clientVersion: "1.06.0.2132",
    packageName: "com.thunder.downloader",
    userAgent: "",
    downloadUserAgent: "Dalvik/2.1.0 (Linux; U; Android 13; M2004J7AC Build/SP1A.210812.016)",
    sdkVersion: "2.0.3.203100 ",
    appId: "1",
    appKey: "appkey",
    redirectUri: "xlaccsdk01://xbase.cloud/callback?state=harbor",
    useVideoUrlDefault: true,
  }),
);
