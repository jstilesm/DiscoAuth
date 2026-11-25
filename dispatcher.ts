import { Socks5ProxyAgent } from "undici";

export const proxyAgent = process.env.ALL_PROXY
  ? new Socks5ProxyAgent(process.env.ALL_PROXY)
  : undefined;
