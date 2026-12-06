# update-litter

Contrôle 100 % local, historique et notifications Telegram pour la litière automatique d'**Update** (`MSP-08 / 01C ZY`) — sans cloud Tuya, sans compte et sans dépendance externe (Node.js 24 stdlib).

## Déploiement sur NAS (UGREEN / Docker Compose)

Colle ce `docker-compose.yml` dans **Docker → Projets → Créer** (remplace `LOCAL_KEY` / `DEVICE_ID` / Telegram) :

```yaml
services:
  update-litter:
    image: ghcr.io/julienchh/update-litter:latest
    container_name: update-litter
    restart: unless-stopped
    network_mode: host
    environment:
      - TZ=Europe/Paris
      - PORT=3080
      - DB_PATH=/app/data/litter.db
      - DEVICE_ID=ton_device_id
      - LOCAL_KEY=ta_local_key
      - DEVICE_IP=192.168.1.50
      - TELEGRAM_BOT_TOKEN=
      - TELEGRAM_CHAT_ID=
      - TELEGRAM_NOTIFY_VISITS=true
    volumes:
      - ./data:/app/data
```

Puis ouvre `http://<IP-de-ton-NAS>:3080` sur ton Android → menu navigateur **« Ajouter à l'écran d'accueil »**.

## Configurer les notifs Telegram (2 min)

1. Parle à `@BotFather` sur Telegram → `/newbot` → copie le token dans `TELEGRAM_BOT_TOKEN`.
2. Envoie un message à ton nouveau bot, puis ouvre `https://api.telegram.org/bot<TOKEN>/getUpdates` → copie ton `chat.id` dans `TELEGRAM_CHAT_ID`.
3. Redémarre le conteneur et clique **Tester** dans les réglages.

## Bloquer Tuya sur ta box / routeur

- Fixe un bail DHCP sur l'adresse MAC de la litière.
- Bloque son accès **Internet (WAN) et DNS** (bloquer aussi le DNS évite que Tuya ne fige son API locale).
- Désinstalle Smart Life (ne clique **pas** sur « Supprimer l'appareil » dedans).
