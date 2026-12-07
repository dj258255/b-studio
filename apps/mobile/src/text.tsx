import { Text as RNText, TextInput as RNTextInput } from 'react-native';
import type { TextInputProps, TextProps } from 'react-native';
import { font } from './theme';

// 본문 글꼴(Pretendard Regular)을 기본으로 깔고 화면의 style이 그 위에 덮는다. 화면은 react-native의 Text·TextInput 대신 이것을 쓴다.
export function Text({ style, ...rest }: TextProps) {
  return <RNText {...rest} style={[font.regular, style]} />;
}

export function TextInput({ style, ...rest }: TextInputProps) {
  return <RNTextInput {...rest} style={[font.regular, style]} />;
}
