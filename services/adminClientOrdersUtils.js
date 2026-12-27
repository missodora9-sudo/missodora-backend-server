function toISO(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate().toISOString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const d = new Date(value);
    return isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === "object" && typeof value.seconds === "number") {
    return new Date(value.seconds * 1000).toISOString();
  }
  return null;
}

function identifiantClientAdmin(valeur) {
  if (typeof valeur !== "string") return null;
  const uid = valeur.trim();
  if (!uid || uid.length > 128) return null;
  if (uid.includes("@") || /\s/.test(uid) || uid.startsWith("guest_"))
    return null;
  return uid;
}

function commandeDuClient(data, uid) {
  return Boolean(data) && String(data.userId || "") === uid;
}

const TAILLE_PAGE_COMMANDES_CLIENT = 100;

function formaterCommandeClient(docSnap, uid) {
  const data = docSnap.data();
  if (!commandeDuClient(data, uid)) return null;
  return {
    id: docSnap.id,
    userId: uid,
    statut: data.statut || "inconnu",
    total: Number(data.total || 0),
    montantRecalcule: Number(data.montantRecalcule || 0),
    reductionAppliquee: Number(data.reductionAppliquee || 0),
    codePromo: data.codePromo || null,
    articlesCount: Array.isArray(data.articles) ? data.articles.length : 0,
    articles: Array.isArray(data.articles) ? data.articles : [],
    adresseLivraison: data.adresseLivraison || null,
    stripePaymentIntentId: data.stripePaymentIntentId || null,
    stripePaymentStatus: data.stripePaymentStatus || null,
    datePaiement: toISO(data.datePaiement),
    createdAt: toISO(data.createdAt),
    updatedAt: toISO(data.updatedAt),
  };
}

function champDatePresent(data) {
  return (
    Boolean(data) && Object.prototype.hasOwnProperty.call(data, "createdAt")
  );
}

function decrireDateCurseur(valeur) {
  if (valeur === null) return { kind: "null" };
  if (valeur === undefined) return null;
  if (typeof valeur.toDate === "function") {
    const date = valeur.toDate();
    return Number.isNaN(date.getTime())
      ? { kind: "null" }
      : { kind: "time", value: date.toISOString() };
  }
  if (valeur instanceof Date) {
    return Number.isNaN(valeur.getTime())
      ? { kind: "null" }
      : { kind: "time", value: valeur.toISOString() };
  }
  if (
    typeof valeur === "object" &&
    typeof valeur.seconds === "number" &&
    Number.isFinite(valeur.seconds)
  ) {
    const date = new Date(valeur.seconds * 1000);
    return Number.isNaN(date.getTime())
      ? { kind: "null" }
      : { kind: "time", value: date.toISOString() };
  }
  if (typeof valeur === "string") return { kind: "string", value: valeur };
  if (typeof valeur === "number" && Number.isFinite(valeur))
    return { kind: "number", value: valeur };
  if (typeof valeur === "boolean") return { kind: "bool", value: valeur };
  return { kind: "opaque" };
}

function valeurCurseurDate(date) {
  if (!date) return undefined;
  if (date.kind === "null") return null;
  if (date.kind === "time") {
    const valeur = new Date(date.value);
    return Number.isNaN(valeur.getTime()) ? undefined : valeur;
  }
  if (date.kind === "string") return date.value;
  if (date.kind === "number") return date.value;
  if (date.kind === "bool") return date.value;
  return undefined;
}

function dateCurseurValide(date) {
  if (!date || typeof date !== "object") return false;
  if (date.kind === "null" || date.kind === "opaque") return true;
  if (date.kind === "time")
    return (
      typeof date.value === "string" &&
      !Number.isNaN(new Date(date.value).getTime())
    );
  if (date.kind === "string") return typeof date.value === "string";
  if (date.kind === "number") return Number.isFinite(date.value);
  if (date.kind === "bool") return typeof date.value === "boolean";
  return false;
}

function decoderCurseurCommandesClient(valeur) {
  if (valeur === undefined || valeur === null || valeur === "") {
    return { phase: "dated" };
  }
  try {
    const json = JSON.parse(
      Buffer.from(String(valeur), "base64url").toString("utf8"),
    );
    if (!json || (json.phase !== "dated" && json.phase !== "undated"))
      return null;
    if (typeof json.id !== "string" || json.id.trim() === "") return null;
    if (json.phase === "undated")
      return { phase: "undated", id: json.id.trim() };
    if (!dateCurseurValide(json.createdAt)) return null;
    const createdAt =
      json.createdAt.kind === "null" || json.createdAt.kind === "opaque"
        ? { kind: json.createdAt.kind }
        : { kind: json.createdAt.kind, value: json.createdAt.value };
    return { phase: "dated", id: json.id.trim(), createdAt };
  } catch {
    return null;
  }
}

function encoderCurseurCommandesClient(curseur) {
  return Buffer.from(JSON.stringify(curseur), "utf8").toString("base64url");
}

function requeteRefuseeFauteIndex(error) {
  const code = error && error.code;
  if (code === 9 || code === "failed-precondition") return true;
  return /requires an index|FAILED_PRECONDITION/i.test(
    String((error && error.message) || ""),
  );
}

function instantDate(valeur) {
  if (valeur instanceof Date) return valeur.getTime();
  if (valeur && typeof valeur.toDate === "function")
    return valeur.toDate().getTime();
  if (valeur && typeof valeur.seconds === "number")
    return valeur.seconds * 1000;
  return NaN;
}

function comparerDatesCommandes(a, b) {
  const va = a.get("createdAt");
  const vb = b.get("createdAt");
  const ra =
    va === null || va === undefined
      ? 0
      : typeof va === "boolean"
        ? 1
        : typeof va === "number"
          ? 2
          : va instanceof Date ||
              typeof va.toDate === "function" ||
              typeof va.seconds === "number"
            ? 3
            : typeof va === "string"
              ? 4
              : 5;
  const rb =
    vb === null || vb === undefined
      ? 0
      : typeof vb === "boolean"
        ? 1
        : typeof vb === "number"
          ? 2
          : vb instanceof Date ||
              typeof vb.toDate === "function" ||
              typeof vb.seconds === "number"
            ? 3
            : typeof vb === "string"
              ? 4
              : 5;
  if (ra !== rb) return rb - ra;
  if (ra === 3) {
    const delta = instantDate(vb) - instantDate(va);
    if (delta !== 0 && !Number.isNaN(delta)) return delta;
  } else if (ra === 4 && va !== vb) {
    return va < vb ? 1 : -1;
  } else if (ra === 2 && va !== vb) {
    return vb - va;
  } else if (ra === 1 && va !== vb) {
    return vb === true ? 1 : -1;
  }
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

module.exports = {
  identifiantClientAdmin,
  commandeDuClient,
  formaterCommandeClient,
  champDatePresent,
  decrireDateCurseur,
  valeurCurseurDate,
  dateCurseurValide,
  decoderCurseurCommandesClient,
  encoderCurseurCommandesClient,
  requeteRefuseeFauteIndex,
  instantDate,
  comparerDatesCommandes,
  TAILLE_PAGE_COMMANDES_CLIENT,
};
