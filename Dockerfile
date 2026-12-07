FROM node:24-alpine

LABEL org.opencontainers.image.source="https://github.com/Julienchh/update-litter"
LABEL org.opencontainers.image.description="Contrôle local et statistiques pour la litière d'Update (MSP-08 / Tuya v3.5)"

WORKDIR /app
COPY tuya.js messages.js server.js ./
COPY public ./public

ENV NODE_ENV=production
ENV PORT=3080
ENV DB_PATH=/app/data/litter.db

VOLUME ["/app/data"]
EXPOSE 3080

CMD ["node", "server.js"]
