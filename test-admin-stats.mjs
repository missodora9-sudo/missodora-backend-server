import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dossier = path.dirname(fileURLToPath(import.meta.url));
const {
  STATUTS_CHIFFRE_AFFAIRES,
  chiffreAffairesDepuisCumulCentimes,
} = require("./adminStats.js");
const { creerRouteurAdminStats } = require("./routes/adminStats.js");

function blocRouteAdminStats() {
  const source = fs.readFileSync(
    path.join(dossier, "routes", "adminStats.js"),
    "utf8",
  );
  const debut = source.indexOf('router.get("/admin/stats"');
  const fin = source.indexOf("module.exports");
  assert.ok(debut >= 0, "route GET /admin/stats introuvable");
  assert.ok(fin > debut, "fin de la route GET /admin/stats introuvable");
  return source.slice(debut, fin);
}

function sourceServer() {
  return fs.readFileSync(path.join(dossier, "server.js"), "utf8");
}

test("2100 centimes donnent 21,00 €", () => {
  const valeur = chiffreAffairesDepuisCumulCentimes(2100);
  assert.equal(valeur, 21);
  assert.equal(valeur.toFixed(2), "21.00");
});

test("plusieurs commandes : le cumul agrégé est converti une seule fois", () => {
  const commandes = [
    { statut: "payée", montantRecalcule: 2100 },
    { statut: "expédiée", montantRecalcule: 1999 },
    { statut: "livrée", montantRecalcule: 50 },
  ];
  const cumulCentimes = commandes.reduce(
    (somme, commande) => somme + commande.montantRecalcule,
    0,
  );
  assert.equal(cumulCentimes, 4149);
  const valeur = chiffreAffairesDepuisCumulCentimes(cumulCentimes);
  assert.equal(valeur, 41.49);
  assert.equal(valeur.toFixed(2), "41.49");
});

test("sans commande payée : 0,00 €", () => {
  assert.equal(chiffreAffairesDepuisCumulCentimes(0), 0);
  assert.equal(chiffreAffairesDepuisCumulCentimes(undefined), 0);
  assert.equal(chiffreAffairesDepuisCumulCentimes(null), 0);
  assert.equal(chiffreAffairesDepuisCumulCentimes(0).toFixed(2), "0.00");
});

test("statuts comptabilisés strictement payée, expédiée et livrée", () => {
  assert.deepEqual([...STATUTS_CHIFFRE_AFFAIRES], [
    "payée",
    "expédiée",
    "livrée",
  ]);
  assert.equal(STATUTS_CHIFFRE_AFFAIRES.includes("annulée"), false);
  assert.equal(STATUTS_CHIFFRE_AFFAIRES.includes("en_attente"), false);

  const commandes = [
    { statut: "payée", montantRecalcule: 2100 },
    { statut: "expédiée", montantRecalcule: 1000 },
    { statut: "livrée", montantRecalcule: 400 },
    { statut: "annulée", montantRecalcule: 9999 },
    { statut: "en_attente", montantRecalcule: 500 },
  ];
  const cumulCentimes = commandes
    .filter((commande) => STATUTS_CHIFFRE_AFFAIRES.includes(commande.statut))
    .reduce((somme, commande) => somme + commande.montantRecalcule, 0);
  assert.equal(cumulCentimes, 3500);
  assert.equal(chiffreAffairesDepuisCumulCentimes(cumulCentimes), 35);
  assert.equal(chiffreAffairesDepuisCumulCentimes(cumulCentimes).toFixed(2), "35.00");
});

test("GET /admin/stats convertit le cumul et conserve les statuts CA", () => {
  const bloc = blocRouteAdminStats();
  assert.match(bloc, /chiffreAffairesDepuisCumulCentimes\(/);
  assert.match(bloc, /where\("statut", "in", STATUTS_CHIFFRE_AFFAIRES\)/);
  assert.equal(
    bloc.includes('where("statut", "in", ["payée", "expédiée", "livrée"])'),
    false,
  );
  assert.match(bloc, /where\("statut", "==", "payée"\)\.count\(\)/);
  assert.match(bloc, /where\("statut", "==", "expédiée"\)\.count\(\)/);
  assert.match(bloc, /where\("statut", "==", "livrée"\)\.count\(\)/);
  assert.match(bloc, /where\("statut", "==", "annulée"\)\.count\(\)/);
});

test("routes/adminStats.js importe le métier et protège la route", () => {
  const source = fs.readFileSync(
    path.join(dossier, "routes", "adminStats.js"),
    "utf8",
  );
  assert.match(source, /function creerRouteurAdminStats\(\{\s*db,\s*requireAdmin\s*\}\)/);
  assert.match(source, /require\("\.\.\/adminStats"\)/);
  assert.match(source, /STATUTS_CHIFFRE_AFFAIRES/);
  assert.match(source, /chiffreAffairesDepuisCumulCentimes/);
  assert.match(
    source,
    /const \{ AggregateField \} = require\("firebase-admin\/firestore"\)/,
  );
  assert.equal(typeof creerRouteurAdminStats, "function");

  const bloc = blocRouteAdminStats();
  assert.match(bloc, /router\.get\("\/admin\/stats", requireAdmin,/);
  assert.match(bloc, /AggregateField\.sum\(\s*"montantRecalcule"/);
  assert.equal(bloc.includes('require("firebase-admin/firestore").AggregateField'), false);
  assert.match(bloc, /status\(503\)\.json\(\{ error: "Firestore indisponible" \}\)/);
  assert.match(
    bloc,
    /status\(\s*500\s*\)[\s\S]*json\(\{ error: "Impossible de charger les statistiques" \}\)/,
  );
  assert.match(
    bloc,
    /where\("statut", "not-in", \["payée", "expédiée", "livrée", "annulée"\]\)/,
  );
  assert.match(bloc, /chiffreAffaires,/);
  assert.match(bloc, /commandesPayees:/);
  assert.match(bloc, /commandesExpediees:/);
  assert.match(bloc, /commandesLivrees:/);
  assert.match(bloc, /commandesAnnulees:/);
  assert.match(bloc, /commandesEnAttente:/);
  assert.match(bloc, /totalCommandes:/);
  assert.match(bloc, /totalUtilisateurs:/);
  assert.match(bloc, /success: true/);
});

test("server.js monte le routeur admin stats et n'embarque plus la route", () => {
  const source = sourceServer();
  assert.match(
    source,
    /const \{ creerRouteurAdminStats \} = require\("\.\/routes\/adminStats"\)/,
  );
  assert.match(
    source,
    /app\.use\(\s*creerRouteurAdminStats\(\{\s*db,\s*requireAdmin,\s*\}\),\s*\)/,
  );
  assert.equal(source.includes('app.get("/admin/stats"'), false);
  assert.equal(source.includes("STATUTS_CHIFFRE_AFFAIRES"), false);
  assert.equal(source.includes("chiffreAffairesDepuisCumulCentimes"), false);
});
