# Workspace missions

L'épine dorsale du workspace tient en deux dossiers versionnés — ce qu'est une
mission (`missions/`) et comment elle avance (`workflows/`) — plus un dossier
local, `playbook/`, qui dit comment on la joue. Le code et les outils du plugin
s'y accrochent ; la configuration et le playbook restent sur le poste.

## Installation

Le plugin n'est pas publié sur npm : il s'installe depuis ce dépôt dans un
profil DSH.

```sh
dsh plugin --profile desktop add github:daedalforge/missions
```

Remplacer `desktop` par le profil utilisé (`web`, `tui`, ...). Au premier
démarrage, le panneau n'a encore aucun projet. La déclaration vit hors du
paquet, dans `$DSH_HOME/missions/projects.yml` (`~/.dsh` par défaut) :

```sh
mkdir -p "${DSH_HOME:-$HOME/.dsh}/missions"
curl -fsSL https://raw.githubusercontent.com/daedalforge/missions/main/missions/projects.example.yml \
  -o "${DSH_HOME:-$HOME/.dsh}/missions/projects.yml"
```

Puis adapter le fichier aux dépôts et trackers du poste. Le playbook local se
place dans `$DSH_HOME/playbook/` ; aucun des deux n'est nécessaire pour lancer
le panneau.

## Une mission vit dans son tracker

Une mission est un travail identifiable par un ticket, et ce ticket vit dans le
tracker du projet : **GitHub** ou **Jira**, jamais dans un fichier local. Le
workspace ne stocke pas l'état des missions ; le tracker en est la seule source
de vérité. Ce dépôt porte la **méthode**, pas les fiches.

Conséquence : pas de mission « locale » ni de mission de méthode. Un travail qui
n'a pas de ticket n'est pas une mission ; il se range dans une mission existante
ou il crée son ticket.

## Un seul type de mission, un seul workflow

Il n'existe plus qu'un type de mission. Le parcours est le même pour toutes :
**cadrage → exécution → revue → clôture**. Ce qui varie d'un projet à l'autre
n'est pas le workflow mais le **tracker** : une mission d'un projet Jira s'ouvre
sur Jira, une mission d'un projet GitHub s'ouvre sur GitHub. Le projet, son dépôt
et son tracker sont déclarés sur chaque poste dans
`$DSH_HOME/missions/projects.yml` (ou `missions/projects.yml` dans un clone),
une copie locale et ignorée par git de
[`missions/projects.example.yml`](missions/projects.example.yml).

## Les trois piliers

- [`missions/`](missions/README.md) — la mission : son identité, ses états, où
  elle vit, le gabarit qui la décrit, et le tableau des projets.
- [`workflows/`](workflows/README.md) — le parcours : une page par étape, plus
  la table de correspondance entre états du workflow et états du tracker.
- `playbook/` (local au poste, ignoré par git) — le mode d'emploi par étape :
  la recette, les règles (code, revue, interdits) et la fiche du dépôt. Son
  contrat de lecture dit quelle page chaque étape lit ; le prompt de session
  nomme cette page, et la session la suit au lieu de redériver la recette. Ses
  pages sont propres à une équipe ou à une entreprise, donc elles ne sont pas
  versionnées.

`workflows/` dit **quoi** faire et garde les états ; `playbook/` dit **comment**,
**sous quelles règles** et **dans quel dépôt**. Une page de playbook ne recopie
pas `workflows/`, elle le cite.

## Ce qui reste sur le poste (hors dépôt)

Le dépôt ne versionne que le code et la méthode générique. Quatre choses vivent
uniquement sur le poste, parce qu'elles nomment des projets, une équipe, une
identité ou des tâches personnelles :

- `$DSH_HOME/missions/projects.yml` — la déclaration des dépôts et trackers du
  poste. Copier `missions/projects.example.yml` à cet emplacement, puis
  l'adapter. Le fichier est ignoré par git ; le panneau le lit au démarrage.
- `$DSH_HOME/missions/pins.yml` — les missions épinglées de ce poste, écrites
  par la punaise du volet. Le fichier est ignoré par git : une épingle range la
  liste pour soi, elle ne se partage pas. Le panneau le crée au premier geste ;
  absent, le fichier vaut « rien d'épinglé ».
- `$DSH_HOME/missions/tasks.yml` — les tâches personnelles de l'onglet
  **Tasks** : du travail qui n'a pas de ticket, écrit par le formulaire de
  l'onglet. Le fichier est ignoré par git, n'est jamais envoyé au tracker et
  n'est pas partagé. Absent, il vaut une liste vide ; cassé, il est signalé et
  n'est jamais réécrit.
- `$DSH_HOME/playbook/` — les pages de méthode propres à une équipe ou à une
  entreprise. Le panneau les lit sur le poste ; elles ne partent pas avec le
  clone.
- `config/` — les dotfiles Emacs, Ghostty et git, `config/links-home.yml` et
  l'empreinte GPG utilisée pour chiffrer les fichiers `.gpg`. Rien de tout cela
  n'est nécessaire au plugin.

Pour retrouver ces réglages sur un autre poste, copier ceux dont on a besoin
depuis le poste d'origine (ou depuis un dépôt privé de dotfiles), puis :

1. `cp missions/projects.example.yml "${DSH_HOME:-$HOME/.dsh}/missions/projects.yml"`
   et adapter les projets ;
2. copier `playbook/` dans `${DSH_HOME:-$HOME/.dsh}/playbook/` ;
3. copier `config/`, puis `node tools/link-config.mjs --check` pour voir les
   liens à poser et `--apply` pour les poser. Dans
   `config/tools/emacs/init-crypto.el`, remplacer l'empreinte par la sienne :
   `epa-file-encrypt-to` ne contient qu'une clé **publique**, jamais la clé
   privée, qui reste dans `~/.gnupg`.

La configuration git du poste suit le même chemin : `config/tools/git/config`
reprend la configuration globale actuelle et y ajoute `pull.rebase = true`, pour
que `git pull` rejoue les commits locaux sans qu'il faille passer `--rebase`.
Un lien le pose à la place de `~/.config/git/config` ; il porte donc aussi
`gpg.format = ssh`, `commit.gpgsign = true` et `machete.traverse.push = false`,
puisque le fichier du dépôt remplace le global. L'identité du poste reste hors
du dépôt, dans `~/.config/git/local`, que le fichier inclut ;
`~/.config/git/attributes` et `~/.config/git/ignore` restent eux aussi hors du
lien. Si le clone disparaît ou change de branche, le lien casse et la
configuration globale perd gpg, la signature et gitmachete — l'identité survit,
elle est dans `local` ; il faut alors reposer le lien depuis
`config/tools/git/config`. Le réglage ne vaut que pour ce poste : `--no-rebase`
reste possible au cas par cas, et un dépôt sans divergence n'est pas rebasé.

`node tools/link-config.mjs` lit `config/links-home.yml` par défaut ; l'option
`--manifest <fichier>` permet d'en éprouver un autre.

## Le plugin

Le panneau vit dans `lib/` : moitié hôte (`index.js`, `trackers/`) et bundle
client. `lib/client.js` est **généré** — éditer `src/client.template.js` et
`lib/view.js`, puis `node tools/build.mjs`. Les helpers de `lib/view.js`
(filtre, groupes, âge relatif) sont purs et testés sans DOM.

Le panneau a deux périmètres de lecture. **Missions** et le **Dashboard** ne
lisent que les missions **ouvertes** : une mission `done` — issue fermée sur
GitHub, statut terminé sur Jira — n'y entre jamais, même si un ancien filtre
Statut la nommait. L'onglet **Done**, entre Missions et Repositories, est la
seule porte vers les missions closes : il lit les `done` dont le dossier est
déclaré sur le poste (`missions/<clé>/mission.yml`), avec sa propre barre de
filtres et son propre cache. Sans dossier déclaré, aucune mission close n'est
même lue ; l'onglet affiche « No done mission declared on this machine. ».
Sa **pastille** affiche le nombre de ces missions closes déclarées : ce compte
se lit au montage, sur sa propre route, sans ouvrir l'onglet ni transporter les
lignes — la lecture close qu'il paie est celle de Done, partagée quand l'onglet
s'ouvre, et les lignes restent demandées à l'ouverture. Avant cette première
réponse, la pastille porte l'icône de refresh animée du thème, pas un zéro.

Une déclaration qui ne résout pas d'issue — numéro absent du dépôt, ou numéro
d'une pull request, qui partage la numérotation — est ignorée sans bruit : Done
rend les missions qui résolvent, et seule une panne du tracker garde son
bandeau.

Depuis cet onglet, une mission close peut être **archivée** : son dossier passe
sous `missions/archives/<dossier>/`, rien n'est supprimé et le tracker n'est pas
modifié — la mission quitte Done et reste sur le disque. Une même clé peut être
archivée plusieurs fois : si `missions/archives/<dossier>/` existe déjà (une
mission re-déclarée après un premier archivage), l'ancien dossier accueille les
fichiers du nouveau sans les écraser — un fichier identique n'est pas dupliqué —
et un fichier de même nom au contenu différent refuse le geste en le nommant.

Done affiche ces closes avec l'arbre des missions : le même champ de recherche
(`aria-label` « Done outline »), les mêmes filtres Type, Épic, Projet,
Priorité, Clear et Missing, les mêmes ancres de checklist, le même volet et le
même clavier. Seul le statut est figé — aucune barre d'états, aucun select — et
le pied de liste compte les lignes closes (`N done`).

L'onglet **Missions** est une liste plate : les missions ouvertes, une par
ligne, à gauche de son volet droit. L'épic n'est plus un niveau de l'arbre mais
une colonne : chaque ligne montre la clé courte de son épic (`MIS-2`), ou une
cellule vide quand la mission n'en a pas. Le titre de l'épic n'est plus
cherchable — une requête par nom d'épic ne déplie plus rien — mais la clé
reste lisible en tête de ligne. Chaque ligne nomme sa priorité : le repère de
trois barres, lu par le lecteur d'écran (« Priority: High », « No priority »
sans niveau), garde sa forme. Elle porte aussi ses story points en texte
(« 5 pts », « 1 pt », « 0.5 pt », rien quand le tracker n'en donne pas),
entre le repère de priorité et la clé de la mission. La demi-pointe fait
partie de l'échelle : une estimation de `0.5` s'écrit « 0.5 pt », un total de
`2.5` porte le pluriel, et `0` reste au singulier (« 0 pt »). L'ordre de la liste
est fixe : priorité décroissante, puis story points croissants, puis clé
de la mission. Une mission bloquée ferme la liste : elle passe après toutes
les missions actionnables, quels que soient sa priorité et ses points. Elle
l'est par le label `blocked` — dont la raison reste un commentaire du ticket —
ou par une dépendance Jira : un lien `Blocks` entrant vers une mission qui
n'a pas encore atteint la revue. Entre missions bloquées, celle dont la raison
nomme la clé d'une autre, ou qui porte cette clé en dépendance, attend que
celle-ci passe d'abord ; la contrainte se propage, et un cycle garde l'ordre
de base. La punaise d'une mission la fait passer devant toutes les autres,
sans changer cet ordre : épingler ne réordonne pas les épinglées entre elles,
et une requête garde ses épinglées en tête. Une seule exception va contre
l'épingle : une mission bloquée ne passe jamais devant son bloqueur visible,
même épinglée. Pendant le défilement de la liste, les épinglées tiennent
le haut : elles restent visibles au-dessus des lignes qui passent dessous,
détachées du reste par une règle et un peu d'air. Au repos, la
liste et le volet vide partagent la largeur : le volet annonce ce qu'une
mission ouvrira, comme celui de Done. Ce volet est monté dans les trois onglets
qui listent des missions — Dashboard, Missions et Done ; **Tasks**,
**Repositories** et **Settings** prennent la largeur qu'il occupait. La liste,
elle, garde sa grille à une colonne.
Le champ de recherche **est** la barre de la liste — `⌘K` l'ouvre, `↑` `↓`
promènent le surlignage, `Entrée` ouvre la fiche, `Échap` referme le volet puis
vide la requête, sans quitter la liste. Les filtres (Type, Epic, Project, Priorité,
Clear, Missing) vivent dans cette colonne, sous le champ et au-dessus de
la bande d'états ; Type, Epic et Project s'ouvrent sur une liste de cases à
cocher — cocher plusieurs valeurs les réunit en OU dans la dimension, les
dimensions restant combinées en ET — et la barre du dessus ne garde que le
libellé Outline et Refresh. Un même matcher répond sur la clé (`206`
trouve `MIS-206`), le titre et la ligne de checklist — une mission trouvée par sa
checklist montre au plus deux ancres puis `+N`, avec son compte
`checklist 3 / 5`. Le compte du champ
nomme **une** famille (`1 of 12`, `2 actions`) : il n'est jamais additionné à
un compte de lot. La bande d'états remplace le select Statut et suit les
filtres et la requête : elle compte les missions que la liste montre, et chaque
état garde son segment, à zéro s'il est exclu. Un clic sur une ligne, ou
`Entrée` sur la ligne surlignée, ouvre la fiche **dans le volet droit de
l'onglet** : le volet de Done, la même largeur, la même fiche — la liste garde
la place qu'elle occupe et le volet prend la sienne. `×` ou `Échap` referment
la fiche ; le volet reste en place, vide, à sa largeur, et la liste ne reprend
pas la place. `Échap` ne vide la requête qu'une fois le volet fermé. Déplacer
le surlignage ne change pas la fiche ouverte, et la sélection survit au
changement d'onglet : revenir sur Missions rouvre la fiche,
un volet fermé le reste. La fiche **lit et
écrit** au même endroit — ses onglets, sa déclaration de branche, sa priorité,
son blocage et sa punaise restent ses seuls gestes ; surligner une action de
déclaration la laisse telle quelle, et `Save branch` est le seul bouton qui
l'écrit. Le pied du volet est une **barre d'action nommée**, réglée par l'état :
un bouton texte **primaire** (`Start a session — <étape>`, `PR validated` en
revue, `Start a session — ship` en `ready-for-prod`, `Archive` en `done`), un
secondaire texte `Check feedback` en revue, la punaise `Pin` / `Unpin` dans
tous les états, et un menu **More** qui nomme et décrit les gestes rares :
`Validate the mission`, `Tolgee import`, `Split into several PRs`, `Open on the
tracker`, `Start a free session`, et le danger `Close the local checkout` en
`ready-for-prod`. Aucun geste rare ne prend la place du primaire ; la punaise
ne dépend ni de l'état ni de la déclaration de la mission, et son propre refus
(un `pins.yml` cassé) laisse l'affichage en place en le disant. L'archive est
le primaire de `done` : son clic ouvre la modale du panneau, qui nomme
`missions/<dossier>/` et `missions/archives/<dossier>/`, et `Confirm archive`
est le second clic ; la fermeture locale, danger de **More**, ouvre la même
modale, qui nomme la branche (toutes les paires d'une mission découpée), le
worktree de mission et tout autre checkout de ces branches. `window.confirm`
n'est jamais employé. Les raccourcis suivent la barre : `S` joue le geste
primaire (et obéit au même verrou), `P` la punaise, `A` l'archive d'une mission
`done`, `M` ouvre **More**, et `Échap` ferme **More**, puis la modale, puis le
volet.

Le menu **More** porte aussi **Validate the mission** sur une mission **cadrée**,
de `ready` à `in-review` (`ready`, `in-progress` ou `in-review`), d'une board
GitHub ou Jira : il ouvre une session qui relit **le ticket seul** — titre,
métadonnées, description et commentaires —, au CLI sur GitHub, par la route de
l'hôte sur Jira, le jeton restant chez l'hôte. Elle éprouve le besoin (est-il
réel, observé, pour qui, borné, non déjà couvert ?), juge sa cohérence avec
lui-même et présente une liste numérotée de constats, chacun avec sa gravité, sa
preuve et la correction proposée. Rien d'autre n'est lu : ni fichier local, ni
journal, ni checklist, ni dépôt, ni branche, ni PR ; aucune vérification
technique. Le bouton n'apparaît qu'à cette fenêtre : ni avant (`to-refine`), ni
après la revue (`ready-for-prod`, `done`). La session s'arrête après la liste :
aucune ligne ne s'applique avant l'accord explicite du demandeur, ligne par
ligne. Après l'accord seulement, et pour les lignes validées seules, elle
corrige le corps du ticket (le reste préservé) et poste un commentaire daté ;
sur Jira, chaque correction est ciblée dans l'ADF, le reste du corps gardant ses
mots et sa mise en forme. Elle ne touche ni au code, ni à un commit, ni à un
push, ni à une PR, ni à l'état, aux labels ou aux champs, ni au journal ou à la
checklist. Aucun constat ne porte sur la forme seule : un ticket écrit autrement
mais complet n'est pas un constat.

Le pied du volet porte aussi **Blind review** quand la mission est **en revue**
(`in-review`), l'état où elle a une PR à relire : le clic ouvre une session
dédiée sur `blindReviewPrompt(mission)`, qui ne joue aucune étape et ne déplace
pas le ticket. Le bouton est absent avant (`to-refine`, `ready`, `in-progress`),
après la revue (`ready-for-prod`, `done`) et sur un état inconnu ; il reste rendu mais désarmé quand le verrou de session refuse (dépôt,
branche ou base manquante, conflit d'états), avec le même message dans
l'infobulle, `aria-describedby="missions-session-blocked"` et la note
`Session blocked:` sous le volet. La session lit **le ticket au CLI**, retrouve
la PR de la branche (`gh pr list --head <branche> --state all`), lit la PR et son
diff (`gh pr view`, `gh pr diff`), les commits depuis la base
(`git log --oneline <base>..<branche>`), puis les pages qui portent les règles et
les standards : `playbook/workspace.md` (les quatorze interdits et le standard
global — titres de PR et messages de commit en anglais), `playbook/execution.md`
(règles de code, de test et de commit, fiche du dépôt) et `playbook/<projet>.md`
quand elle existe. La lecture est **à l'aveugle** : ni journal, ni checklist, ni
historique de session avant le verdict — un contrat de prompt, pas une isolation
technique. Chaque constat cite la règle violée avec sa page et sa section, sa
gravité (`bloquant` / `majeur` / `mineur`), sa preuve et la correction
proposée ; un constat sans règle citée n'est pas un constat, et « aucun
constat » reste une réponse valable, preuves de lecture à l'appui. Le verdict
s'écrit **au journal et à la checklist seuls** — section
`Revue à l'aveugle — <date>`, bloc de preuves (verdict, PR et tête lue, pages
lues, constats, contrôles exécutés) — : la session n'écrit ni code, ni commit,
ni push, ni review ou commentaire de PR, ni corps ou commentaire de ticket, ni
label, statut ou champ, elle ne merge pas et n'écrit pas sur `main`. Sans PR,
elle le dit et s'arrête sans écrire ; sur une mission découpée, elle lit chaque
PR de la pile ; si le worktree de mission manque ou n'est pas sur la branche,
elle le dit et s'arrête sans écrire. Ce geste rejoue une lecture : il ne
remplace ni la revue `in-review` (qui constate la validation des collègues et
pose `ready-for-prod`), ni l'exécution, et ne pose aucun état.

Une ligne de mission fait 38 px et un filet sépare deux missions voisines,
jamais avant la première ni après la dernière. Sous 900 px, le volet garde la
largeur de celui de Done (`max-width: 46 %`) et la liste prend le reste : rien
ne déborde horizontalement. Les lignes de checklist viennent de
`GET missions/api/checklist-index`, mémorisé trente secondes (`?refresh=1` le
paie à nouveau) : une lecture disque par ouverture de panneau, pas une par
frappe. Les gestes comptent `search.q` (palier de longueur), `search.family`,
`preview.kind` (`mission` seulement), `mission.open` avec son `from` (`row`) et
`mission.pin` (`pin` ou `unpin`). **Done** monte le même arbre, avec son
propre champ et ses propres filtres : un seul chemin de liste pour les deux
onglets.

Le **Dashboard** est une **file de travail**, plus un digest : une seule liste,
cinq segments numérotés — **Needs you** (le repos), **In flight**, **Bugs**,
**High-priority**, **All open** — et les missions **épinglées** dans un groupe
`Pinned` au-dessus de la file, hors de leur segment pour ne pas se doubler.
Chaque ligne porte son point d'état, sa clé, son titre, son épic, sa priorité et
son âge ; la ligne s'ouvre dans le **volet du Dashboard**, le bouton
`Start session` ouvre la session de l'étape (prompt prérempli, rien n'est
envoyé) sans ouvrir la fiche, et le bouton `Pin` / `Unpin` écrit `pins.yml` et
remonte la ligne. La file n'a **plus de plafond de dix** et **plus de lien
`View all N`** : elle défile. Un filtre d'épic à côté de l'en-tête restreint la
file et ses comptes ; l'en-tête porte `Refresh`, `Open Missions`, et la portée
`N need you · N open · N projects`. Le clic d'une ligne ne change pas d'onglet ;
le volet du Dashboard offre `Open full mission` pour la fiche complète dans
l'onglet Missions. Sous 960 px, le volet passe sous la file. Les missions
bloquées restent hors de `Needs you`, `In flight`, `Bugs` et `High-priority` —
elles attendent une autre mission, pas vous — mais `All open` les liste et la
portée les compte.

**Repositories** croise les missions ouvertes avec le scan des dépôts — la route
`missions/api/repositories/summary`, mémorisée cinq minutes
(`SUMMARY_TTL_MS`) et partagée entre appels simultanés — en deux cartes :
*Branches to push* (une branche de mission que le scan porte, jamais poussée
ou en avance sur son amont) et *Checkouts to fix* (un dépôt illisible, en
retard ou sale, une raison par ligne, la plus grave).
Le résumé des dépôts ne se relit qu'à l'ouverture du Dashboard et à son tick,
quand c'est l'onglet ouvert et la page visible, jamais avec `?refresh=1` : le
bouton **Retry** est le seul à forcer. Un scan en échec garde les lignes et
nomme l'échec, jamais un zéro.

Done et Repositories gardent leur volet, comme avant : la fiche de la mission
close ou celle du dépôt choisi, et l'invitation quand rien n'est choisi. Un
segment vide
le dit dans son vocabulaire (« Nothing is waiting on you. », « Nothing is in
progress. », « No unblocked bug before its release. », « No unblocked
high-priority story before its release. », « No open mission is assigned to you
yet. »). La portée de l'en-tête continue de compter toutes les missions
ouvertes, prêtes à partir et bloquées incluses.

Un projet peut déclarer ses **traductions** dans sa copie locale de
`missions/projects.yml` — `translations.locales`,
`translations.languageFile`, `translations.reference`. Le volet d'une mission de
ce projet gagne alors un bouton **Tolgee import**, tant que la mission est en
`in-progress` ou `in-review` — le geste s'arrête là : prête pour la production ou
livrée, la mission ne l'offre plus, et un projet sans locales ne l'offre jamais.
Le bouton lit le contenu de la
branche (`git show <branche>:<fichier>`) pour les fichiers que son diff change,
relève les clés `t()` qu'ils utilisent et écrit
`missions/<dossier>/import-tolgee.xliff` avec celles qui manquent ou sont vides
dans au moins une locale déclarée. Les clés sans valeur dans la locale de
référence sont listées à part, jamais dans le fichier ; Tolgee n'est jamais appelé, l'import du fichier
reste un geste manuel.

## Les thèmes

Le panneau propose deux thèmes, choisis dans le sélecteur **Theme** et retenus
dans la session (`missions.theme`) : **Default** et **Naruto**. Un thème n'a pas
sa propre copie de la mise en page : le thème illustré porte la peau
`data-skin="paper"` et n'apporte que ses tokens `--skin-*` et ses rares
variantes de décor. Naruto affiche la photo du village, le portrait de Konoha,
le kicker « Konoha · mission log » et la marque 忍, en clair comme en sombre. Le
bandeau vit sans JavaScript et sans quitter le compositeur : seuls `transform`
et `opacity` bougent, donc l'animation tourne à 60 fps même quand le panneau
relit GitHub. La caméra dérive de ±4 % sur 14 s, une brume défile en 60 s, une
lumière traverse le cadre toutes les 12 s et neuf poussières montent sans fin ;
le portrait et la bulle, eux, ne bougent plus. Chaque boucle revient exactement
à son état de départ : la dérive est une boucle `alternate`, la brume un motif
carrelé qui se décale d'une période entière, et la lumière comme les grains
s'éteignent à zéro aux deux bouts du cycle — la couture ne se voit donc jamais.
`prefers-reduced-motion: reduce` coupe les quatre animations. Le
thème par défaut garde le panneau sobre du host ; une valeur stockée inconnue,
comme l'ancien identifiant `noel`, retombe sur Default.

## La barre et Settings

La barre porte six onglets — **Dashboard**, **Missions**, **Done**, **Tasks**,
**Repositories**, **Settings** — chacun devant son icône : un trait géométrique
dans le thème par défaut, un motif manga dans le thème manga. Le libellé reste
le nom accessible ; l'icône n'est qu'un repère (16 px, `currentColor`). Quatre
onglets portent une pastille de compte : **Missions**, **Done**, **Tasks** et
**Repositories**. Celle de Tasks compte les tâches encore ouvertes : elle est
lue au montage sur la route locale `missions/api/tasks/count`, qu'aucun lecteur
de tracker ne sert — le store du poste suffit —, et recalée après chaque
écriture sur la liste que la réponse rend, sans second aller-retour. Tant qu'un
compte n'est pas prouvé, la pastille porte l'icône de refresh du thème, animée,
à la place du nombre ; le chiffre la remplace à la première réponse entière,
sans requête de plus.

**Tasks** gère les tâches personnelles qui n'ont pas de ticket, avec le layout
des missions : une colonne de liste qui porte sa barre de recherche, et un volet
de détail à droite de 380 px (au plus 46 % de la largeur). Une tâche porte un
titre obligatoire, une description multiligne facultative, une priorité
(**Urgent**, **High**, **Normal**, **Low** ; Normal par défaut) et une échéance
facultative, choisie au sélecteur de date natif dont la valeur lue est
`YYYY-MM-DD` ; il n'y a plus de champ Catégorie.

La barre cherche dans la référence, le titre et la description, sans tenir
compte de la casse ni des accents : `#12` comme `12` trouvent la tâche `#12`,
jamais `#112`. `⌘K` (ou `Ctrl+K`) amène le focus dans le champ, `↑` et `↓`
déplacent le surlignage, `Entrée` ouvre la tâche surlignée, et `Échap` ferme le
volet ouvert avant de vider la requête. Chaque ligne ne montre que sa référence
`#<id>` et son titre : les ouvertes passent avant les terminées, chaque groupe
dans l'ordre du fichier, et une tâche terminée garde sa ligne, titre barré.

Le volet montre la référence, le titre, la description, la priorité, l'échéance
et l'état terminé. Il porte les gestes : **Done**/**Reopen** bascule l'état,
**Edit** charge les quatre champs, **Save** les enregistre, **Cancel** rend le
détail, **Delete** retire la tâche du fichier et vide le volet. Au repos, le
volet reste vide et invite à sélectionner une tâche ; **New task** le remplit
d'un formulaire vide (titre, description, priorité, échéance) avec **Add** et
**Cancel**. Un refus de l'hôte — 400 sur une saisie invalide, 404 sur une tâche
inconnue, 409 sur un `tasks.yml` illisible — s'affiche dans le volet sans perdre
la liste. Rien de tout cela ne passe par le tracker : ni mission, ni label, ni
commentaire.

Le volet porte aussi **New session**, y compris pour une tâche terminée : le
panneau ouvre une session dans son workspace, nommée d'après la tâche, et son
composer reçoit le titre, la description, la priorité, l'échéance et l'état,
avec la mention qu'il s'agit d'une tâche personnelle sans ticket ni mission.
Rien n'est envoyé automatiquement, et `tasks.yml` n'est pas touché : la tâche ne
note jamais qu'une session l'a ouverte. Tant que le workspace du panneau n'est
pas résolu, le bouton reste désarmé et le volet en donne la raison.

Les tâches vivent dans `missions/tasks.yml`, à côté de `pins.yml`, ignoré par
git. La description accepte plusieurs lignes : elle s'écrit en bloc YAML, sinon
les retours à la ligne seraient repliés en espaces, et la lecture les rend
tels quels ; vide, elle vaut `null`. La clé `category` n'est plus lue : un
`tasks.yml` qui en porte encore une garde sa valeur jusqu'à la première
écriture, qui la retire — aucune migration n'est faite d'office. Un champ est
refusé par l'hôte — titre vide, priorité inconnue, échéance qui n'est pas une
date réelle comme `2026-02-30` ou `10/12/2026`, description qui n'est pas du
texte — avec un message et sans écrire le fichier ; modifier ou supprimer une
tâche d'un identifiant inconnu répond 404, et une écriture sur un fichier
illisible ou portant une entrée invalide répond 409 sans le réécrire. Fichier
absent : la liste est vide et l'onglet le dit. Fichier cassé : le message s'affiche,
l'onglet reste utilisable, les tâches valides restent visibles et le fichier
n'est jamais réparé d'office. L'identifiant d'une tâche est un entier stable,
attribué au-delà du plus grand identifiant déjà servi : une tâche supprimée ne
rend pas son numéro.

La pastille de **Missions** se comporte de même : elle attend la première
réponse de la liste ouverte pour publier son compte. Un zéro n'est donc publié
que si la liste a répondu — un premier échec ou une première réponse partielle
laisse la pastille en attente, et une relecture ultérieure garde le chiffre déjà
prouvé au lieu de ramener le loader ou de repasser par zéro.

**Repositories** découpe la racine du workspace en trois segments numérotés —
**All** (le repos), **Clones**, **Worktrees** — à la place de l'ancien
interrupteur `Show worktrees`. Le segment ne vit que la vue : revenir sur
l'onglet retrouve `All`, et rien n'est écrit dans la session. L'en-tête garde le
compte du scan et la racine ; un segment vide le dit au lieu de retomber sur
l'autre genre. Un bouton **Clean up** y propose les worktrees **propres** et
**sans commit en avance** sur leur amont (la lecture locale de « fusionné ») :
il ouvre une modale qui liste chaque dossier et sa branche, puis supprime les
dossiers un par un ; un worktree qui a bougé entre-temps est refusé par l'hôte
et rapporté, la branche n'est jamais supprimée (une worktree sans amont n'est
pas proposée : rien ne prouve qu'elle est fusionnée).

Entre l'en-tête et la liste, quand le genre affiché a des lignes, la barre de
**Repositories** cherche dans le nom, la branche affichée et le sujet du dernier
commit — jamais dans le chemin — et son filtre **State** garde les lignes qui
répondent à l'un des quatre états : **Clean**, **Dirty**, **Detached**,
**Unreadable**. Les états se recouvrent (un dépôt détaché et sale répond aux
deux), la recherche et les états se combinent, et le tout s'applique au genre
que le segment montre : l'en-tête et les pastilles, eux, restent les comptes du
scan. Quand aucune ligne ne répond, la liste le dit et un bouton efface la
barre. Le choix ne vit que la session — `missions.repositories.filters` dans
`sessionStorage` — et une barre vide n'y laisse aucune clé.

Chaque ligne de worktree porte un menu **⋯** nommé (`Push`, `Bring into main`,
`Remove worktree`) : l'envoi pousse sa branche vers son amont (**push**), la
bascule ramène sa branche dans le checkout principal (**adopt**), la
suppression retire son dossier et garde sa branche (**remove**, danger). Un
clone ne porte aucun de ces gestes. Les deux gestes destructeurs ouvrent la
modale du panneau, qui nomme le dossier, le chemin et la branche gardée ;
`window.confirm` n'est plus employé. L'envoi part en un
clic, sans confirmation. Une branche sans amont part sur `origin` avec
`--set-upstream` ; une branche qui a un amont part sous **bail** :
`git push --force-with-lease` sur le remote et sur la ref que l'amont nomme,
donc la ref distante n'est réécrite que si elle est encore celle que le poste
a lue. `main` ne se pousse jamais : un worktree sur `main` a son bouton
désarmé, et une branche dont l'amont est `main` est refusée avant tout geste.
Le bail ne fetch pas : si l'amont a bougé depuis le dernier fetch, git refuse
l'envoi (« stale info ») ; si un fetch a rafraîchi la ref de suivi et que la
branche a divergé, le bail passe et écrase ce que ce fetch a révélé. Une
branche en retard seul ne pousse pas : l'hôte lit son amont mais ne lance
aucun envoi, et le bandeau nomme le retard. Un arbre
sale se pousse : git n'envoie que les commits, le panneau ne commit ni ne
stashe. Sur un worktree détaché, le bouton est désarmé : il n'y a pas de
branche à envoyer. `adopt` et `remove`, eux, demandent confirmation puis un
`POST` ; quand le dossier ne tient que des fichiers ignorés, l'hôte refuse une
première fois et le second accord les emporte avec lui. Le bandeau au-dessus de
la liste dit le résultat, la liste relit le scan, et le volet ouvert sur le
checkout disparu se ferme. Un clone ne porte aucun des trois gestes : il n'a ni
checkout principal, ni dossier à rendre, ni branche de worktree à envoyer.

**Settings** range les trois vues qui ne lisent ni le tracker ni la liste des
missions ouvertes : **Usage**, puis **Workflows**, puis **Playbook**, dans une
navigation verticale à gauche. La section ouverte est la seule montée ; Usage
est le défaut. Le volet droit n'y est plus monté : les trois sections prennent
la largeur qu'il occupait (380 px), et les quatre autres onglets gardent le
leur, vide ou garni. Le panneau de Settings est un conteneur (`container-type:
inline-size`) : sous 560 px de large, Workflows passe à une colonne ; le
Playbook a son propre seuil à 820 px, où son rail se replie en pastilles et son
en-tête s'empile, si bien qu'un panneau étroit dans une large fenêtre ne
déborde pas. Aucune clé de stockage nouvelle :
`missions.tab` range la section
(`usage`, `workflows`, `playbook`) tant que Settings est ouvert, si bien qu'une
session restée sur l'un de ces anciens onglets rouvre Settings sur cette
section ; une valeur inconnue retombe sur le Dashboard.

La section Playbook ouvre la page retenue par `missions.playbook-page` — la
première tant que rien n'est rangé — et ne touche jamais l'index. Elle se lit
comme un parcours : un rail de 208 px porte les quatre étapes **Cadrage**,
**Exécution**, **Revue**, **Clôture**, chacune avec son état d'entrée → sortie
et son compte de lignes, puis **Workspace** sous **Transversal** ; la page
ouverte montre son sur-titre d'étape, son titre, `playbook/<page>.md` et son
nombre de lignes, le contrat de lecture (pastilles `Entrée · …` →
`Sortie · …`, document de l'étape cité) et le gate que l'hôte calcule : les six
sections, la ligne d'état, le document cité et le budget de 200 lignes — ambre
à 200/200, rouge au-delà. Le corps est le markdown **rendu** par l'hôte
(`lib/playbook-markdown.js`), jamais la source brute : titres de section
numérotés `01` à `06`, listes, tableaux, cases à cocher, code inline, gras,
italiques, liens, citations et blocs de code — les deux dernières constructions
sont couvertes par le test unitaire du rendu, aucune page actuelle ne les porte
et elles restent hors du périmètre de cette mission.
`Lire | Écrire` bascule entre la lecture et une zone monospace ; le brouillon y
demande confirmation avant de changer de page ou de revenir en lecture,
`Annuler` le rend au fichier, `Enregistrer` (ou `⌘S`) l'envoie avec sa version
`mtimeMs`. Le serveur refuse toute écriture que `node tools/check-playbook.mjs`
ne valide pas, et un fichier changé sous l'éditeur répond 409 sans rien écrire.
Sous Settings, pas de bandeau tracker, et le rafraîchissement périodique ne
relit jamais la liste des missions ouvertes.

## Le relevé d'usage

Le panneau tient sa propre comptabilité : chaque geste — un onglet, un filtre,
un tiroir, une session — incrémente un compteur local. Un geste = un `POST
missions/api/usage`, jamais attendu et jamais bloquant : si le relevé échoue, le
clic qu'il comptait se fait quand même. Rien ne sort de la machine : le fichier
est `$DSH_HOME/storages/dsh-missions/usage.json`, écrit en une fois (dossier,
fichier temporaire, `rename`), avec au plus 32 détails distincts de 64 caractères
par geste.

La section **Usage** de **Settings** lit ce fichier par
`GET missions/api/usage` et le lit comme un rapport : les gestes utilisés rangés
par section et par nombre, le total et la fenêtre couverte, les gestes jamais
utilisés, et les identifiants retirés du registre — qui gardent leur compte au
lieu d'être effacés. Le registre `USAGE_ELEMENTS` ([`lib/view.js`](lib/view.js))
est la seule source des identifiants, libellés et sections ; ajouter un geste,
c'est l'y déclarer et l'appeler par `track()`.

Chaque ligne porte un verdict, imprimé avec le compte qui l'a produit. Aucun
verdict avant que la **porte** soit franchie — 7 jours et 20 gestes depuis
`startedAt` : un relevé jeune ne sait rien, et le dire vaut mieux que d'inventer.
Passé la porte, le verdict se lit dans cet ordre : **Remove** (0 usage),
**Improve** (dernier usage il y a plus de 30 jours, quel que soit son passé, ou
1 à 2 usages), **Grow** (≥ 15 usages, ou ≥ 10 % des gestes), **Keep** (le reste,
c'est-à-dire 3 à 14 usages récents et discrets). Ces seuils sont des hypothèses
de départ, pas des ordres : un verdict lit des nombres, le panneau ne supprime
jamais un geste.

## Conventions

- **Le code est en anglais** : identifiants, chaînes, commentaires, messages
  d'erreur, libellés d'interface. C'est la langue de l'outillage et des API
  qu'il appelle.
- **La documentation est en français** : ce README, `missions/`, `workflows/`
  et les fiches de mission.
- Une PR se renseigne comme son issue : assignation, type, état, lien, milestone
  ([`workflows/execution.md`](workflows/execution.md)).

## Règles de lecture

- Un document de workflow décrit **un geste**, pas un outil : les commandes
  Jira et GitHub sont données côte à côte quand elles diffèrent.
- Un critère d'acceptation sans preuve n'est pas un critère ; sans scénario, il
  n'en est pas un non plus : la fiche nomme 2 à 4 scénarios principaux en
  Given/When/Then, et chaque étape dit ce qui doit être vérifiable à sa sortie.
- Ce dépôt ne contient ni code produit, ni fiche de mission, ni journal de
  session.
