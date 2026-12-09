/**
 * 셸 칸을 띄울 때 셸 통합(OSC 133)을 넣는다. 사용자의 rc 파일(.zshrc·.bashrc 등)은 읽기만 하고 고치지 않고, 사용자 설정을 덮어쓰지 않는다.
 * 파일은 셸마다 임시 폴더에 만들고(권한 0700) 셸이 끝나면 지운다.
 *
 * zsh: ZDOTDIR을 임시 폴더로 바꿔 띄우면 zsh가 거기의 .zshenv를 먼저 읽는다. 그 파일은 곧바로 ZDOTDIR을 사용자의 값으로 되돌리고
 *      사용자의 .zshenv를 읽은 뒤 후크를 건다(이후의 .zprofile·.zshrc는 사용자 폴더에서 평소처럼 읽힌다. /etc/zshrc 같은 시스템 파일이 ZDOTDIR을 보고 만드는 경로도 그대로다).
 * bash: `bash -l` 그대로 띄우되 환경 변수 PROMPT_COMMAND에 "임시 파일을 읽어라"를 넣는다. 사용자의 프로필·rc를 다 읽은 뒤 첫 프롬프트 직전에 불려
 *      자기 자리를 후크로 바꾼다. 사용자가 PROMPT_COMMAND를 통째로 덮어썼으면 불리지 않아 통합이 없는 셸이 된다(exec는 거절한다).
 *      PS0(출력 시작 표지)이 bash 4.4부터라 그보다 낮은 bash(macOS의 /bin/bash 3.2)는 통합을 켜지 않는다.
 * 그 밖의 셸(fish·sh·nu 등)은 통합 없이 이전처럼 `-l`로 띄운다.
 *
 * 표지에는 셸마다 정한 무작위 표식(aid)을 싣는다. 표식은 셸 안의 비수출 변수에만 두고 환경 변수는 읽자마자 지워, 이후 띄우는 프로그램의 환경에 남지 않는다.
 * 후크가 어긋나면(우리 후크가 맨 앞에서 불리지 않음, precmd 함수가 있음 등) 표지를 내지 않는다 — exec는 모르는 상태를 거절한다.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export type IntegrationKind = 'zsh' | 'bash' | 'none';

export interface ShellPlan {
  kind: IntegrationKind;
  file: string;
  args: string[];
  env: Record<string, string>;
  /** 표지에 실린 표식. 통합이 없으면 undefined */
  nonce?: string;
  /** 임시 파일을 지운다(여러 번 불려도 된다) */
  cleanup(): void;
}

const PREFIX = 'jangseung-shell-';

const ZSH_ENV = `# jangseung 셸 통합(zsh): 사용자 파일은 고치지 않는다
if [[ -n \${JANGSEUNG_USER_ZDOTDIR-} ]]; then ZDOTDIR=$JANGSEUNG_USER_ZDOTDIR; else unset ZDOTDIR; fi
unset JANGSEUNG_USER_ZDOTDIR
typeset -g __jgs_aid=$JANGSEUNG_AID
unset JANGSEUNG_AID
[[ -r \${ZDOTDIR:-$HOME}/.zshenv ]] && source \${ZDOTDIR:-$HOME}/.zshenv
if [[ -o interactive && -n $__jgs_aid ]]; then
  typeset -g __jgs_ran=
  typeset -g __jgs_ok=
  __jgs_eolset=
  __jgs_eolv=
  __jgs_eolactive=
  __jgs_precmd() {
    local __e=$?
    # preexec가 바꿔 둔 PROMPT_EOL_MARK를 원래대로 돌린다
    if [[ -n $__jgs_eolactive ]]; then
      if [[ -n $__jgs_eolset ]]; then PROMPT_EOL_MARK=$__jgs_eolv; else unset PROMPT_EOL_MARK; fi
      __jgs_eolactive=
    fi
    # 우리 후크가 맨 앞이 아니거나 precmd 함수가 있으면 $?가 이미 달라졌을 수 있다: 표지를 내지 않는다
    if [[ \${precmd_functions[1]} != __jgs_precmd || -n \${functions[precmd]-} ]]; then __jgs_ran=; __jgs_ok=; return $__e; fi
    __jgs_ok=1
    if [[ -n $__jgs_ran ]]; then printf '\\e]133;D;%s;aid=%s\\a' "$__e" "$__jgs_aid"; fi
    __jgs_ran=
    printf '\\e]133;A;aid=%s\\a' "$__jgs_aid"
    return $__e
  }
  __jgs_preexec() {
    __jgs_ran=1
    printf '\\e]133;C;aid=%s\\a' "$__jgs_aid"
    # zsh는 명령이 끝나면 프롬프트 줄을 맞추려고 "%"와 공백을 찍는다(PROMPT_SP). 그것이 출력에 섞이지 않게 그 앞에 출력 끝 표지(E)를 끼운다.
    # PROMPT_EOL_MARK는 이 명령이 도는 동안만 바꾸고 첫 precmd에서 돌려놓는다
    if (( \${+PROMPT_EOL_MARK} )); then __jgs_eolset=1; __jgs_eolv=$PROMPT_EOL_MARK; else __jgs_eolset=; __jgs_eolv='%B%S%#%s%b'; fi
    __jgs_eolactive=1
    PROMPT_EOL_MARK=$'%{\\e]133;E;aid='$__jgs_aid$'\\a%}'$__jgs_eolv
  }
  # 입력 시작(B)은 프롬프트 끝에 붙인다. 끝 표지(D)를 믿을 수 없는 프롬프트에서는 B도 붙이지 않는다(그러면 exec는 "프롬프트가 아님"으로 거절한다)
  __jgs_ps1() {
    local __b=$'%{\\e]133;B;aid='$__jgs_aid$'\\a%}'
    if [[ -n $__jgs_ok ]]; then
      [[ $PS1 == *"$__b" ]] || PS1+=$__b
    else
      PS1=\${PS1//"$__b"/}
    fi
  }
  # 사용자의 .zshrc가 다 읽힌 뒤 첫 프롬프트 직전에 후크를 건다
  __jgs_boot() {
    precmd_functions=(__jgs_precmd \${precmd_functions:#__jgs_boot} __jgs_ps1)
    preexec_functions=(\${preexec_functions:#__jgs_preexec} __jgs_preexec)
    __jgs_precmd
    __jgs_ps1
  }
  precmd_functions=(__jgs_boot $precmd_functions)
fi
`;

const BASH_HOOK = `# jangseung 셸 통합(bash): 첫 프롬프트 직전에 PROMPT_COMMAND 맨 앞에서 읽힌다
__jgs_aid=$JANGSEUNG_AID
unset JANGSEUNG_AID
export -n PROMPT_COMMAND
__jgs_snip=". '\${BASH_SOURCE[0]}'"
if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )) && [[ -n $__jgs_aid && $PROMPT_COMMAND == "$__jgs_snip"* ]]; then
  __jgs_first=1
  __jgs_ok=
  __jgs_pre() {
    local e=$?
    # 우리 후크가 맨 앞이 아니면 $?가 이미 달라졌을 수 있다: 표지를 내지 않는다
    if [[ $PROMPT_COMMAND != __jgs_pre* ]]; then __jgs_ok=; return $e; fi
    __jgs_ok=1
    if [[ -z $__jgs_first ]]; then printf '\\e]133;D;%s;aid=%s\\a' "$e" "$__jgs_aid"; fi
    __jgs_first=
    printf '\\e]133;A;aid=%s\\a' "$__jgs_aid"
    return $e
  }
  __jgs_post() {
    local e=$?
    local b=$'\\\\[\\e]133;B;aid='$__jgs_aid$'\\a\\\\]'
    if [[ -n $__jgs_ok ]]; then
      [[ $PS1 == *"$b" ]] || PS1+=$b
    else
      PS1=\${PS1//"$b"/}
    fi
    return $e
  }
  PS0+=$'\\e]133;C;aid='$__jgs_aid$'\\a'
  PROMPT_COMMAND="__jgs_pre\${PROMPT_COMMAND#"$__jgs_snip"};__jgs_post"
  __jgs_pre
  __jgs_post
else
  PROMPT_COMMAND="\${PROMPT_COMMAND#"$__jgs_snip"}"
  PROMPT_COMMAND="\${PROMPT_COMMAND#;}"
  unset __jgs_aid
fi
unset __jgs_snip
`;

/** 셸 칸으로 띄울 셸과 인자·환경을 정한다. 셸 통합을 넣을 수 있으면 임시 파일을 만든다 */
export function planShell(shell: string, env: Record<string, string>, options: { tmpRoot?: string; nonce?: string } = {}): ShellPlan {
  const base = path.basename(shell);
  const none: ShellPlan = { kind: 'none', file: shell, args: ['-l'], env, cleanup: () => {} };
  if (base !== 'zsh' && base !== 'bash') return none;
  if (!path.isAbsolute(shell)) return none;
  const nonce = options.nonce ?? randomBytes(16).toString('hex');
  let dir: string;
  try {
    dir = mkdtempSync(path.join(options.tmpRoot ?? tmpdir(), PREFIX)); // 권한 0700
  } catch {
    return none;
  }
  const cleanup = (): void => {
    // 우리가 만든 임시 폴더(고유한 이름, 우리 접두사)만 지운다
    if (path.basename(dir).startsWith(PREFIX) && path.dirname(dir) === (options.tmpRoot ?? tmpdir())) rmSync(dir, { recursive: true, force: true });
  };
  try {
    if (base === 'zsh') {
      writeFileSync(path.join(dir, '.zshenv'), ZSH_ENV, { mode: 0o600 });
      return { kind: 'zsh', file: shell, args: ['-l'], env: { ...env, ZDOTDIR: dir, JANGSEUNG_USER_ZDOTDIR: env.ZDOTDIR ?? '', JANGSEUNG_AID: nonce }, nonce, cleanup };
    }
    const hook = path.join(dir, 'hook.bash');
    writeFileSync(hook, BASH_HOOK, { mode: 0o600 });
    const snippet = `. '${hook}'`;
    return { kind: 'bash', file: shell, args: ['-l'], env: { ...env, PROMPT_COMMAND: env.PROMPT_COMMAND ? `${snippet};${env.PROMPT_COMMAND}` : snippet, JANGSEUNG_AID: nonce }, nonce, cleanup };
  } catch {
    cleanup();
    return none;
  }
}
