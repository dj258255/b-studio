#!/usr/bin/env node
// b-studio-launcher: 옛 이름의 명령. `jangseung`과 같은 진입점을 돌리고 이름이 바뀌었다는 안내 한 줄만 stderr로 낸다(#1690)
// scripts/install-cli.mjs가 이 표시로 옛 링크를 알아본다. 기계가 읽는 출력(--json)을 깨지 않도록 stdout에는 쓰지 않는다
process.stderr.write('b-studio 명령은 jangseung으로 바뀌었습니다. 앞으로는 jangseung을 치세요\n');
await import('./jangseung.mjs');
