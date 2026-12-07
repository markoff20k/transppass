#!/bin/sh
# Roda na subida do nginx (/docker-entrypoint.d). Guarda os arquivos de cada
# versão do front num volume: quem estava com a tela aberta durante um deploy
# continua achando os arquivos da versão que carregou (relatórios, telas
# carregadas sob demanda), sem precisar recarregar a página.
set -e
STORE=/srv/assets
mkdir -p "$STORE"
# Versões com mais de 30 dias saem; os arquivos da versão atual são copiados logo abaixo.
find "$STORE" -type f -mtime +30 | xargs -r rm -f
cp -n /usr/share/nginx/html/assets/* "$STORE"/
