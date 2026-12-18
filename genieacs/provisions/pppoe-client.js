// PPPoE client em MikroTik (TR-181, RouterOS). Usado pela aba "PPPoE" da interface (preset ui-pppoe-<id>).
// args[0]=LowerLayers (padrao Device.Ethernet.Link.1) args[1]=usuario args[2]=senha args[3]=ServiceName
const lower   = args[0] || "Device.Ethernet.Link.1";
const user    = args[1] || "";
const pass    = args[2] || "";
const service = args[3] || "";

const ppp = "Device.PPP.Interface.[X_MIKROTIK_Type:PPPoE]";

if (!user) {
  log("pppoe-client: sem usuario (args[1]); nada feito");
} else {
  // Garante 1 instancia (AddObject) ja com Type=PPPoE
  declare(ppp, null, {path: 1});

  declare(ppp + ".LowerLayers",       {value: 1}, {value: lower});
  declare(ppp + ".Username",          {value: 1}, {value: user});
  declare(ppp + ".Password",          {value: 1}, {value: pass});
  declare(ppp + ".PPPoE.ServiceName", {value: 1}, {value: service});
  declare(ppp + ".ConnectionTrigger", {value: 1}, {value: "AlwaysOn"});
  declare(ppp + ".Enable",            {value: 1}, {value: true});
}
