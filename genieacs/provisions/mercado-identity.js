// Padrao "mercado": monta o identity a partir das tags do dispositivo.
// Tags usadas: "mercado" (grupo), "loja-NNN" (numero) e "nome-XXXX" (nome, sem espaco)
let num = null, nome = null;
for (const p of declare("Tags.*", {value: 1})) {
  const t = p.path.split(".")[1];
  if (t.indexOf("loja-") === 0) num = t.substring(5);
  if (t.indexOf("nome-") === 0) nome = t.substring(5).toUpperCase();
}
if (num && nome) {
  const identity = num + "-MERCADO-" + nome;
  log("mercado-identity: " + identity);
  declare("Device.DeviceInfo.X_MIKROTIK_SystemIdentity", {value: Date.now()}, {value: identity});
} else {
  log("mercado-identity: faltam tags loja-NNN e/ou nome-XXXX");
}
