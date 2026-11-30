// 난수 폴리필이 가장 먼저 와야 한다(tweetnacl이 키와 nonce를 만들 때 쓴다)
import 'react-native-get-random-values';
import { registerRootComponent } from 'expo';
import App from './src/App';

registerRootComponent(App);
