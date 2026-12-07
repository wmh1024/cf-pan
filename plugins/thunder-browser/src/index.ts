/**
 * 迅雷浏览器 (Thunder Browser) drive driver, ported from OpenList's `thunder_browser`
 * (ThunderBrowser + ThunderBrowserExpert). Objects carry their xbase "space" in `extra`.
 */
import { defineDriver } from "@cf-pan/sdk";
import { xunleiPlugin, type XlConfig } from "./core";

export default defineDriver<XlConfig>(
  xunleiPlugin({
    variant: "browser",
    name: "thunder-browser",
    displayName: "迅雷浏览器",
    description: "Xunlei browser cloud drive (x-api-pan.xunlei.com), including the super safe box.",
    openlist: ["ThunderBrowser", "ThunderBrowserExpert"],
    apiUrl: "https://x-api-pan.xunlei.com/drive/v1",
    xluserUrl: "https://xluser-ssl.xunlei.com/v1",
    algorithms: [
      "Cw4kArmKJ/aOiFTxnQ0ES+D4mbbrIUsFn",
      "HIGg0Qfbpm5ThZ/RJfjoao4YwgT9/M",
      "u/PUD",
      "OlAm8tPkOF1qO5bXxRN2iFttuDldrg",
      "FFIiM6sFhWhU7tIMVUKOF7CUv/KzgwwV8FE",
      "yN",
      "4m5mglrIHksI6wYdq",
      "LXEfS7",
      "T+p+C+F2yjgsUtiXWU/cMNYEtJI4pq7GofW",
      "14BrGIEMXkbvFvZ49nDUfVCRcHYFOJ1BP1Y",
      "kWIH3Row",
      "RAmRTKNCjucPWC",
    ],
    clientId: "ZUBzD9J_XPXfn7f7",
    clientSecret: "yESVmHecEe6F0aou69vl-g",
    clientVersion: "1.40.0.7208",
    packageName: "com.xunlei.browser",
    userAgent: "",
    downloadUserAgent: "AndroidDownloadManager/13 (Linux; U; Android 13; M2004J7AC Build/SP1A.210812.016)",
    sdkVersion: "509300",
    appId: "22062",
    appKey: "a5d7416858147a4ab99573872ffccef8",
    redirectUri: "xlaccsdk01://xunlei.com/callback?state=harbor",
    coreLogin: {
      url: "https://xluser-ssl.xunlei.com/xluser.core.login/v3/login",
      userAgent: "android-ok-http-client/xl-acc-sdk/version-5.0.9.509300",
      sequenceNo: "1000010",
      appName: "ANDROID-com.xunlei.browser",
      sdkVersion: "509300",
    },
    useVideoUrlDefault: false,
  }),
);
