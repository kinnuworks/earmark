import { sellerInfos } from "@/lib/server/agent";
import { clients, network, researchVault, tokenBalance } from "@/lib/server/chain";
import { env } from "@/lib/server/env";
import { jsonError } from "@/lib/server/http";
import { modelSpendToday, rateLimit } from "@/lib/server/limits";

// Health of the money path: relayer gas, demo customer funds, model spend today.
export async function GET(req: Request) {
  try {
    rateLimit(req, "status", 60);
    const { pub, accounts, main } = clients();
    const rv = researchVault();
    const [relayerWei, customerUnits, agentUnits, agentWei] = await Promise.all([
      pub.getBalance({ address: accounts.relayer.address }),
      tokenBalance(accounts.customer.address),
      tokenBalance(accounts.agent.address),
      pub.getBalance({ address: accounts.agent.address }),
    ]);
    const sellers = await sellerInfos();
    return Response.json({
      network: network(),
      relayer: { address: accounts.relayer.address, wei: relayerWei.toString() },
      customer: { address: accounts.customer.address, units: customerUnits.toString() },
      agent: { address: accounts.agent.address, units: agentUnits.toString(), wei: agentWei.toString() },
      sellers: sellers.map((s) => ({ name: s.name, address: s.address, listPrice: s.listPrice })),
      // the research desk: its own vault, agent and treasury; its seller address is in the main set
      research: { vault: rv.address, agent: rv.agent.address, seller: main.researchSeller!.address, treasury: env.researchTreasury() },
      modelSpendTodayUsd: modelSpendToday(),
      dailyModelCapUsd: env.dailyModelCapUsd(),
    });
  } catch (e) {
    return jsonError(e);
  }
}
