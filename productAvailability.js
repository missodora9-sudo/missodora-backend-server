const COLLECTION_DISPONIBILITE = 'product_availability';

function identifiantProduitArticle(article) {
  const brut = String(article?.productId || article?.id || '').trim();
  return brut.replace(/-\d+ml$/i, '');
}

function identifiantsProduitsCommande(articles) {
  const ids = [];
  const vus = new Set();
  for (const article of Array.isArray(articles) ? articles : []) {
    const id = identifiantProduitArticle(article);
    if (!id || vus.has(id)) continue;
    vus.add(id);
    ids.push(id);
  }
  return ids;
}

function documentIndiqueDisponible(existe, data) {
  if (!existe) return true;
  return Boolean(data) && data.disponible === true;
}

function lireBooleenDisponible(valeur) {
  return valeur === true || valeur === false ? valeur : null;
}

async function lireCarteDisponibilite(db) {
  const snapshot = await db.collection(COLLECTION_DISPONIBILITE).get();
  const carte = new Map();
  snapshot.forEach((docSnap) => {
    carte.set(String(docSnap.id), docSnap.data() || {});
  });
  return carte;
}

function disponibiliteProduit(carte, productId) {
  const id = String(productId || '');
  if (!carte.has(id)) return true;
  return documentIndiqueDisponible(true, carte.get(id));
}

async function trouverProduitsIndisponibles(db, articles, productById) {
  const indisponibles = [];
  for (const productId of identifiantsProduitsCommande(articles)) {
    if (!productById.has(productId)) continue;
    const snap = await db.collection(COLLECTION_DISPONIBILITE).doc(productId).get();
    if (!documentIndiqueDisponible(snap.exists, snap.exists ? snap.data() : null)) {
      indisponibles.push({
        productId,
        nom: productById.get(productId)?.nom || productId,
      });
    }
  }
  return indisponibles;
}

async function trouverProduitsIndisponiblesTransaction(
  transaction,
  db,
  articles,
  productById,
) {
  const indisponibles = [];
  for (const productId of identifiantsProduitsCommande(articles)) {
    if (!productById.has(productId)) continue;
    const ref = db.collection(COLLECTION_DISPONIBILITE).doc(productId);
    const snap = await transaction.get(ref);
    if (!documentIndiqueDisponible(snap.exists, snap.exists ? snap.data() : null)) {
      indisponibles.push({
        productId,
        nom: productById.get(productId)?.nom || productId,
      });
    }
  }
  return indisponibles;
}

function reponseProduitIndisponible(indisponibles) {
  const noms = indisponibles.map((item) => item.nom).filter(Boolean);
  const liste = noms.length > 0 ? noms.join(', ') : 'un produit';
  return {
    error: 'PRODUCT_UNAVAILABLE',
    message: `Ce produit n'est plus disponible à l'achat : ${liste}. Aucun paiement n'a été lancé.`,
    produits: indisponibles.map((item) => item.productId),
  };
}

module.exports = {
  COLLECTION_DISPONIBILITE,
  identifiantProduitArticle,
  identifiantsProduitsCommande,
  documentIndiqueDisponible,
  lireBooleenDisponible,
  lireCarteDisponibilite,
  disponibiliteProduit,
  trouverProduitsIndisponibles,
  trouverProduitsIndisponiblesTransaction,
  reponseProduitIndisponible,
};
