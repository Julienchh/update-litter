'use strict';

// Seuils de durée (en secondes) pour distinguer un passage éclair / reniflage d'un vrai passage.
const SHORT_VISIT_MAX_S = 30;
const LONG_VISIT_MIN_S = 120;

const VISIT_POOLS = {
  // Passage court (<= 20 sec) : elle vient juste renifler, inspecter ou chercher son caca
  short: [
    "Update est passée voir si son caca était toujours là. Elle est restée bouche bée pendant {dur} quand elle a vu qu'il avait disparu !",
    'Update vient de renifler sa merde pendant {dur}...',
    "Fausse alerte : Update est juste rentrée {dur} pour vérifier que tout était bien propre.",
    "Update a fait son inspection qualité pendant {dur}. Verdict : toujours rien à voler, {kg} de pure déception.",
    "Passage éclair d'Update ({dur}), elle a juste mis le nez dedans pour voir si son trésor avait survécu au nettoyage.",
    "Update est allée renifler la litière pendant {dur}, puis elle s'est barrée comme si de rien n'était.",
    "Elle nous prend pour qui celle-là ? {dur} dans la litière juste pour contrôler le ménage ({kg} sur la balance).",
    "Update est venue gratter deux grains de sable pendant {dur} et elle est repartie. Faut pas chercher à comprendre.",
    "Juste un coucou de {dur} dans la litière pour Update, apparemment c'était pas encore l'heure.",
    "Update a posé ses {kg} dans la litière pendant {dur} histoire de voir si la machine lui avait encore volé son caca.",
    "Inspection express d'Update : {dur} montre en main, rien déposé, elle voulait juste sniffer l'ambiance.",
    "Update vient de faire un aller-retour de {dur} dans la litière. Clairement juste du repérage.",
    "Elle est restée {dur} à fixer le vide dans la litière. Je crois qu'Update réalise toujours pas où passent ses crottes.",
    "Update s'est pointée ({kg}), a reniflé pendant {dur}, puis a décidé que finalement non.",
    "Micro passage d'Update pendant {dur} — même pas le temps de faire pipi, c'était juste de la curiosité.",
    "Update est venue checker le bac pendant {dur}. RAS, c'est juste la cheffe de chantier qui surveille.",
  ],

  // Vrai passage (21 sec à 1 min 59) : elle fait vraiment ses affaires
  normal: [
    "J'en connais une qui vient de faire ses affaires pendant {dur} !",
    'Mission accomplie pour Update : {dur} dans la litière, et toujours {kg} au compteur.',
    "Update vient de lâcher l'affaire dans la litière ({dur} chrono).",
    "Bon, Update s'est bien soulagée pendant {dur}. La balance annonce {kg}.",
    "Update sort tout juste des toilettes après {dur} d'intense concentration.",
    "C'est bon, Update a posé sa pêche ! {dur} de travail bien fait.",
    'Update est passée aux choses sérieuses pendant {dur} ({kg} sur la pesée).',
    'Une de plus au compteur : Update vient de passer {dur} à creuser sa vie dans la litière.',
    'Update vient de faire son petit tour aux WC, {dur} et {kg} tout ronds.',
    "Chut, Update vient de finir sa petite commission ({dur}). Elle a l'air plutôt fière d'elle.",
    "Update s'est fait plaisir dans la litière pendant {dur}. Maintenant place au cycle de nettoyage !",
    'Passage validé pour Update : {dur} dedans, {kg} affichés, rien à signaler.',
    'Update vient de sortir de sa cabine privée après {dur}. Bonne chance au filtre.',
    "J'en connais une qui pèse {kg} et qui vient de se sentir beaucoup plus légère après {dur} dans la litière.",
    'Update a fait son affaire en {dur} chrono, propre, net, sans bavure.',
    'Petite pause technique de {dur} pour Update. Le sable a pris cher.',
    'Update vient de passer à la litière ({kg}), on est sur un vrai passage de {dur} là.',
    'Update est ressortie de la litière toute légère... Enfin {kg} quand même.',
  ],

  // Grosse session (>= 2 min) : elle campe dedans
  long: [
    'Eh ben ! Update vient de camper {dur} dans la litière, elle avait pris son journal ou quoi ?',
    'Grosse session pour Update : {dur} enfermée dans la litière ({kg} sur la balance). Ça rigolait pas.',
    "Update est restée {dur} dans sa litière... Je crois qu'elle essayait de creuser un tunnel jusqu'en Chine.",
    "Ah ouais quand même, {dur} dans la litière pour Update. C'était du lourd visiblement.",
    "Update vient enfin de sortir après {dur} ! Elle a dû reconstruire tout le désert du Sahara là-dedans.",
    'Session marathon pour mademoiselle Update : {dur} de grand chantier ({kg}).',
    "J'ai cru qu'elle allait y dormir... Update est restée {dur} dans la litière !",
    "Update a posé ses {kg} pendant {dur} dans le bac. À ce niveau-là c'est plus une litière, c'est un bureau.",
    'Pfiou, {dur} dans la litière pour Update. On laisse la machine gérer la suite hein.',
    'Update vient de battre des records de squattage : {dur} à tout retourner dans le sable.',
  ],

  // Repli si la litière n'a pas envoyé la durée
  unknown: [
    'Update vient de passer faire un tour dans la litière ({kg} sur la balance).',
    "J'en connais une qui vient de passer à la litière ({kg}).",
    'Update sort tout juste de la litière, la balance indique {kg}.',
    'Update vient de faire un passage dans la litière !',
    "J'en connais une qui vient d'aller faire un tour dans sa litière.",
  ],
};

const BAG_FULL_POOL = [
  'Pense à changer le sac de la litière, Update en est déjà à {used}/{limit} passages !',
  'Le sac de la litière commence à être bien plein ({used}/{limit} passages), va falloir le changer bientôt.',
  'Petit rappel sac poubelle : déjà {used} passages sur {limit} depuis le dernier changement.',
  'Update a bien rentabilisé le sac ({used}/{limit} passages), il est temps de le changer !',
];

const FAULT_POOL = [
  "Petit souci sur la litière d'Update : {fault}. Faut aller jeter un œil.",
  "La litière d'Update fait des siennes : {fault}.",
];

const FAULT_CLEARED_POOL = [
  "C'est bon, la litière d'Update est repartie normalement.",
  "Problème réglé, la litière d'Update remarche normalement.",
];

const TEST_POOL = [
  "Coucou, c'est bon les notifs de la litière d'Update marchent nickel !",
  "Test OK ! Tu recevras bien les nouvelles des aventures d'Update ici.",
];

const lastPicked = new Map();

function formatDuration(seconds) {
  const s = Math.round(Number(seconds));
  if (!Number.isFinite(s) || s <= 0) return null;
  if (s < 60) return `${s} sec`;
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return rem ? `${mins} min ${String(rem).padStart(2, '0')}` : `${mins} min`;
}

function formatWeight(weightG) {
  const g = Number(weightG);
  if (!Number.isFinite(g) || g <= 0) return null;
  return `${(g / 1000).toFixed(2).replace('.', ',')} kg`;
}

function classifyVisit(durationS) {
  const s = Number(durationS);
  if (!Number.isFinite(s) || s <= 0) return 'unknown';
  if (s <= SHORT_VISIT_MAX_S) return 'short';
  if (s >= LONG_VISIT_MIN_S) return 'long';
  return 'normal';
}

function pickFrom(bucket, pool, rng = Math.random) {
  const prev = lastPicked.get(bucket);
  const candidates = pool.length > 1 && prev ? pool.filter((t) => t !== prev) : pool;
  const chosen = candidates[Math.floor(rng() * candidates.length)] || pool[0];
  lastPicked.set(bucket, chosen);
  return chosen;
}

function render(template, vars) {
  return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
}

function formatVisitMessage(visit = {}, rng = Math.random) {
  const dur = formatDuration(visit.duration_s);
  const kg = formatWeight(visit.weight_g);
  const kind = classifyVisit(visit.duration_s);
  const filterEligible = (list) =>
    list.filter((t) => (!t.includes('{dur}') || dur) && (!t.includes('{kg}') || kg));

  let eligible = filterEligible(VISIT_POOLS[kind]);
  let bucket = `visit:${kind}`;
  if (!eligible.length) {
    eligible = filterEligible(VISIT_POOLS.unknown);
    bucket = 'visit:unknown';
  }
  return render(pickFrom(bucket, eligible, rng), { dur, kg });
}

function formatBagFullMessage(used, limit, rng = Math.random) {
  return render(pickFrom('bag', BAG_FULL_POOL, rng), { used, limit });
}

function formatFaultMessage(fault, rng = Math.random) {
  return render(pickFrom('fault', FAULT_POOL, rng), { fault });
}

function formatFaultClearedMessage(rng = Math.random) {
  return pickFrom('fault_cleared', FAULT_CLEARED_POOL, rng);
}

function formatTestMessage(rng = Math.random) {
  return pickFrom('test', TEST_POOL, rng);
}

module.exports = {
  SHORT_VISIT_MAX_S,
  LONG_VISIT_MIN_S,
  VISIT_POOLS,
  formatDuration,
  formatWeight,
  classifyVisit,
  formatVisitMessage,
  formatBagFullMessage,
  formatFaultMessage,
  formatFaultClearedMessage,
  formatTestMessage,
};
