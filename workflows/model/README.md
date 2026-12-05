# Modèles de workflow

Un fichier par workflow, dans `workflows/model/`. Les workflows gardés hors du
dépôt vivent dans `workflows/local/model/` : même format, autre dossier (voir
« Workflows locaux »). Les quatre steps de la
méthode s'appellent `framing.yml`, `execution.yml`, `review.yml` et `closure.yml`
; le parcours des statuses s'appelle `statuses.yml`. Tout autre fichier `.yml` du
dossier est un workflow de plus ; la liste du panneau est le dossier. Le
sous-dossier `actions/` ne contient pas des workflows mais les **action flows**
(voir plus bas) : `loadWorkflows` ne lit que les `*.yml` du dossier, donc il les
ignore.

Le document `workflows/<workflow>.md` reste la référence : il dit ce que
l'étape demande. Le modèle en est la vue éditable — les points et les arcs — et
le panneau (onglet **Workflows**) l'édite et le crée. Le modèle n'est jamais la
source : quand les deux divergent, la concordance le signale, elle ne le répare
pas.

## Deux genres

`kind` vaut `step` ou `statuses`. Absent, il vaut `step` : les quatre modèles
d'étape n'ont pas eu à être réécrits.

- Un workflow **d'étape** a des **gestes** : chaque nœud cite la section du
  document où le geste est décrit, et un écrivain.
- Un workflow de **statuses** a des **états** : chaque nœud est un état canonique
  de `missions/projects.yml`, avec son libellé lisible, sa description et la
  projection du tracker. Il n'a ni section ni écrivain — un état n'est pas un
  geste. Ses six nœuds se lisent une fois chacun, dans l'ordre du vocabulaire,
  et ses arcs sont les **événements** qui font passer d'un état à l'autre.

## Ce que contient un fichier d'étape

```yaml
workflow: framing            # le nom de l'étape, égal au nom du fichier
title: Framing               # ce que le panneau affiche
description: Lire le ticket # facultatif : 280 caractères au plus
document: workflows/framing.md
entry: to-refine             # l'état d'où l'étape part
exit:
  - ready                    # les états où l'étape peut s'arrêter
nodes:
  - id: lire-ticket          # slug unique, jamais le nom d'un état
    label: Lire le ticket et son contexte
    section: Ce qu'on fait   # un titre du document
    writer: session          # qui fait le geste
    condition: …             # facultatif : quand le geste s'applique
    artifact: …              # facultatif : ce qu'il laisse derrière lui
    gate: …                  # facultatif : ce qu'il doit satisfaire
edges:
  - from: to-refine          # un état ou un geste
    to: lire-ticket          # un geste ou un état
    when: …                  # facultatif : la condition de la transition
```

`description` est facultatif et purement documentaire : 280 caractères au plus,
écrite seulement quand elle est renseignée. Un retour à la ligne y est permis ;
le YAML l'écrit alors en bloc (`|-`) et le panneau l'édite dans un `textarea` de
trois lignes. C'est elle que la carte de la liste affiche, sur deux lignes au
plus ; sans elle, la carte montre `summary`, le premier paragraphe du document.

`writer` vaut `requester`, `session` ou `tool`.

## Ce que contient un fichier de statuses

```yaml
workflow: statuses
kind: statuses
title: Statuses des missions
document: workflows/statuses.md
entry: to-refine
exit:
  - done
nodes:                       # les six états canoniques, une fois chacun
  - id: to-refine
    label: À cadrer
    description: Le ticket est ouvert ; rien n'est encore décidé.
    tracker: statut natif Backlog
edges:                       # les événements, d'un état au suivant
  - from: to-refine
    to: ready
    when: framing validé
    writer: session
    artifact: statut natif Todo
    gate: neuf cases du framing cochées et accord du requester
```

Un arc de statuses porte, en plus de `from`, `to` et `when`, les trois champs
facultatifs `writer`, `artifact` et `gate`. Le panneau les édite ; un modèle
d'étape qui les porte reste valide, et le panneau les y affiche aussi.

## Les action flows

Un **workflow** est le cycle de vie : il possède les états. Une **action** est un
nœud d'un workflow : elle ne possède pas d'état. Un **action flow** est la
procédure d'une action — ses conditions d'entrée, ses steps ordonnées, sa gate,
ses interdits et sa preuve de sortie. Il ne vit pas tout seul : il cite le nœud
qu'il documente.

Un action flow n'est pas un genre de workflow : c'est un type de modèle à part,
`kind: action-flow`, rangé dans les jumeaux `actions/` des deux dossiers de
modèles.

| Rangement | Modèle | Lien |
| --- | --- | --- |
| versionné | `workflows/model/actions/<clé>.yml` | un nœud de `workflows/model/<workflow>.yml` |
| local | `workflows/local/model/actions/<clé>.yml` | un nœud local ou versionné |

Le premier flow est `workflows/model/actions/splitting.yml`, la procédure du
nœud `split` de la review (`section: Quand la PR est trop grosse`,
`writer: session`). Sa procédure est aussi écrite en prose dans
`workflows/review.md` et dans le prompt de découpe (`SPLIT_BRIEF`) : le YAML en
est la transcription structurée et éditable, le prompt reste la source exécutée
pour ce lot.

## Ce que contient un fichier d'action flow

```yaml
kind: action-flow              # le type, toujours écrit
flow: splitting                # la clé, égale au nom du fichier
title: Split une PR trop grosse
description: …                 # facultatif : 280 caractères au plus
workflow: review               # un workflow qui existe
action: split               # un nœud de ce workflow
section: Quand la PR est trop grosse   # la section du nœud, texte exact
writer: session                # l'écrivain du nœud, texte exact
entry:                         # les conditions d'entrée, au moins une
  - la PR est trop grosse pour une review sérieuse
steps:                         # les steps, dans l'ordre, sans doublon
  - Retrouver la PR de la branche avec `gh pr list --head <branche> --state all`
gate: le requester a confirmé le splitting
forbidden:                     # les gestes que la session ne fait pas
  - merger une PR
  - écrire sur `main`
proof: la liste `branches:` écrite par la route, une PR ouverte par partie
```

Les treize clés sont `kind`, `flow`, `title`, `description`, `workflow`,
`action`, `section`, `writer`, `entry`, `steps`, `gate`, `forbidden` et `proof`.
`description` est le seul champ facultatif ; `entry`, `steps`, `gate`,
`forbidden` et `proof` sont obligatoires et non vides. Un flow n'a ni `document`
ni `local` : il cite la section du document de son workflow, et c'est le dossier
qui dit son rangement.

## Éditer un action flow

Dans l'onglet **Workflows**, un action flow est une entrée de la même liste
qu'un workflow, avec le badge **Action flow** et le lien `review › split`. Sa
fiche a deux onglets :

- **Informations** : le titre, la description, et le lien (`flow`, `workflow`,
  `action`, `section`, `writer`) en lecture seule — il vient du nœud ;
- **Procédure** : les conditions d'entrée, les steps (ajout, suppression,
  ordre), la gate, les interdits et la preuve de sortie.

**Enregistrer** poste le flow à `POST /missions/api/action-flows/model` ; le
serveur valide et n'écrit rien en cas de refus. **Annuler** revient au dernier
état lu. La création et le déplacement depuis le panneau n'existent pas : un
flow s'ajoute par un commit, puis s'édite en place.

## Règles

Le fichier est validé à chaque écriture, et par `node tools/check-workflows.mjs`.

- **Clés strictes** : une clé inconnue est refusée — une faute de frappe se voit
  au lieu de se perdre. Un nœud de statuses qui porte `section` est une clé
  inconnue.
- **Ids** : pour une étape, slug (`a-z`, `0-9`, tirets), unique, distinct du nom
  d'un état. Pour les statuses, l'id est un état canonique, unique.
- **États** : `entry` et `exit` viennent du vocabulaire canonique de
  `missions/projects.yml`. Un état inconnu est refusé.
- **Six états** : le workflow de statuses les cite tous, une fois chacun, dans
  l'ordre du vocabulaire.
- **Sections** : le `section` d'un geste doit être un titre du document de
  l'étape, texte exact. Un titre sans geste est une **section orpheline** — un
  avertissement, pas une erreur. Les statuses n'ont pas de section.
- **Arcs** : `from` et `to` désignent un point connu ; pas de boucle sur soi,
  pas de double arc. Tout point doit être joignable depuis `entry`, et chaque
  `exit` joignable. Un graphe sans aucun arc est un brouillon valide : c'est ce
  qu'écrit la création d'un workflow.
- **Pas de coordonnées** : le panneau calcule le dessin. Le fichier ne dit que
  le graphe.
- **Action flows** : `flow` est unique entre les deux dossiers et égal au nom du
  fichier ; le couple `(workflow, action)` est unique ; `workflow` existe et
  `action` est un nœud de ce workflow ; `section` et `writer` sont ceux du nœud,
  texte exact ; les steps ne se répètent pas ; une clé inconnue est refusée.
  Un flow orphelin (workflow ou action inconnus, section ou écrivain divergents,
  gate vide) est refusé avec son fichier et son champ.

## Créer un workflow

Le panneau le fait par le bouton **Nouveau workflow**, dans l'onglet
**Informations** du panneau de droite : **trois champs seulement**, le titre, la
description et le genre (`Steps` ou `Statuses`). Tout le reste est dérivé du
titre ou posé par défaut, et n'est jamais ressaisi.

- **La clé** est le titre replié en slug : accents retirés, casse basse, tout ce
  qui n'est pas une lettre ou un chiffre devient un tiret, 80 caractères au
  plus. `Déjà vu !` donne `deja-vu` ; un titre sans lettre ni chiffre est
  refusé (`invalid-key`).
- **Le document** est `workflows/<clé>.md`, ou `workflows/local/<clé>.md`
  quand le workflow est local.
- **Le rangement** se choisit avec le switch **Versionné**, coché par défaut.
  Décoché, le modèle et son document partent sous `workflows/local/`, que git
  ignore ; le même switch, dans l'onglet **Informations**, les déplace plus
  tard. La clé et le document sont uniques entre les deux dossiers.
- **L'entrée** vaut `to-refine`, **les sorties** valent `[done]`. La validation
  reste stricte : un état inconnu est refusé comme avant.
- **Le document** naît avec un squelette : `# <titre>\n\n## Ce qu'on fait\n`
  pour un parcours d'steps — la section que le premier geste citera — et
  `# <titre>\n` pour un vocabulaire de statuses.
- **Une collision** est refusée, jamais suffixée : si `workflows/model/<clé>.yml`
  ou `workflows/<clé>.md` existe déjà, la création rend 400 (`duplicate-key` ou
  `duplicate-document`) et n'écrit rien.

Le formulaire de création n'envoie que `{ title, description, kind }`. La route
accepte encore `workflow`, `document`, `entry` et `exit` quand un appel direct
les fournit — c'est la compatibilité des tests, pas la voie du panneau.

## Modifier un workflow

Cliquer un workflow ouvre le panneau sur l'onglet **Informations** : le titre, la
**description**, l'entrée et les sorties s'éditent ; la **clé**, le **genre** et
le **document** se lisent seulement — la clé nomme les fichiers, le genre change
la nature du modèle. **Enregistrer** poste le modèle complet à
`missions/api/workflows/model` ; **Annuler** revient au dernier état lu.

Quand le titre change, le premier titre de niveau 1 du document est réécrit en
`# <titre>` et le reste du fichier n'est pas touché. Sans changement de titre,
le document n'est pas réécrit. Un document absent n'est jamais créé par une
sauvegarde.

L'onglet **Graphe** porte l'édition du point et de l'arc sélectionnés, la carte
**Graphe** et le formulaire d'arc ; cliquer un nœud du canevas y bascule.

## Vérifier à la main

```sh
node tools/check-workflows.mjs
```

La commande lit `missions/projects.yml` pour le vocabulaire, charge les modèles
et les action flows des deux dossiers, et affiche pour chacun son genre, ses
compteurs, ses erreurs et ses sections orphelines. Elle vérifie aussi le lien de
chaque flow vers son workflow et son nœud, et sort en erreur (code 1) dès qu'un
modèle ou un flow est invalide, en nommant le fichier fautif.

## Workflows locaux

Un workflow peut rester sur le poste, hors de git. Deux dossiers suffisent :

| Rangement | Modèle | Document |
| --- | --- | --- |
| versionné | `workflows/model/<clé>.yml` | `workflows/<clé>.md` |
| local | `workflows/local/model/<clé>.yml` | `workflows/local/<clé>.md` |

`workflows/local/` est dans `.gitignore` : un clone neuf ne le porte pas, et
`check-workflows` ne s'en plaint pas. Le **dossier** dit le rangement, jamais le
YAML : aucun champ `local` n'existe dans le modèle, sinon un fichier versionné
pourrait désigner un fichier ignoré.

Règles du rangement :

- le `document` d'un modèle local reste sous `workflows/local/` ; celui d'un
  modèle versionné reste sous `workflows/` — hors de son dossier, il est refusé
  (`document-outside-folder`) ;
- une clé n'existe que dans un dossier à la fois : la création et le
  déplacement refusent une clé ou un document déjà pris par l'autre dossier ;
- le déplacement est un seul geste : le serveur valide, écrit la cible, puis
  supprime la source, et réécrit `document` à la convention du dossier cible.
  Un workflow sans document se déplace sans en créer.
