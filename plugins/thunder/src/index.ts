/**
 * 迅雷云盘 (Thunder) driver, ported from OpenList's `thunder` (Thunder + ThunderExpert).
 * The expert options are exposed as optional fields whose defaults match the simple driver.
 */
import { defineDriver } from "@cf-pan/sdk";
import { xunleiPlugin, type XlConfig } from "./core";

export default defineDriver<XlConfig>(
  xunleiPlugin({
    variant: "thunder",
    name: "thunder",
    displayName: "迅雷云盘",
    description: "Xunlei / Thunder cloud drive (pan.xunlei.com).",
    openlist: ["Thunder", "ThunderExpert"],
    apiUrl: "https://api-pan.xunlei.com/drive/v1",
    xluserUrl: "https://xluser-ssl.xunlei.com/v1",
    algorithms: [
      "9uJNVj/wLmdwKrJaVj/omlQ",
      "Oz64Lp0GigmChHMf/6TNfxx7O9PyopcczMsnf",
      "Eb+L7Ce+Ej48u",
      "jKY0",
      "ASr0zCl6v8W4aidjPK5KHd1Lq3t+vBFf41dqv5+fnOd",
      "wQlozdg6r1qxh0eRmt3QgNXOvSZO6q/GXK",
      "gmirk+ciAvIgA/cxUUCema47jr/YToixTT+Q6O",
      "5IiCoM9B1/788ntB",
      "P07JH0h6qoM6TSUAK2aL9T5s2QBVeY9JWvalf",
      "+oK0AN",
    ],
    clientId: "Xp6vsxz_7IYVw2BB",
    clientSecret: "Xp6vsy4tN9toTVdMSpomVdXpRmES",
    clientVersion: "8.31.0.9726",
    packageName: "com.xunlei.downloadprovider",
    userAgent:
      "ANDROID-com.xunlei.downloadprovider/8.31.0.9726 netWorkType/5G appid/40 deviceName/Xiaomi_M2004j7ac deviceModel/M2004J7AC OSVersion/12 protocolVersion/301 platformVersion/10 sdkVersion/512000 Oauth2Client/0.9 (Linux 4_14_186-perf-gddfs8vbb238b) (JAVA 0)",
    downloadUserAgent: "Dalvik/2.1.0 (Linux; U; Android 12; M2004J7AC Build/SP1A.210812.016)",
    sdkVersion: "512000",
    appId: "40",
    appKey: "34a062aaa22f906fca4fefe9fb3a3021",
    redirectUri: "xlaccsdk01://xunlei.com/callback?state=harbor",
    coreLogin: {
      url: "https://xluser-ssl.xunlei.com/xluser.core.login/v3/login",
      userAgent: "android-ok-http-client/xl-acc-sdk/version-5.0.12.512000",
      sequenceNo: "1000012",
      clientVersion: "8.31.0.9726",
      appName: "ANDROID-com.xunlei.downloadprovider",
      sdkVersion: "512000",
    },
    useVideoUrlDefault: false,
  }),
);
