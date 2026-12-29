// Compile the Android viewer's pure Java validator on a desktop JDK, without a device.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const source = readFileSync(new URL('../companion/app/src/main/java/dev/orethium/portfolio/MainActivity.java', import.meta.url), 'utf8');
const method:RegExpMatchArray|null = source.match(/    static boolean hasWalletShape\(String value\)\{[\s\S]+?\n    \}/);
assert.ok(method, 'Missing portfolio shape check');
assert.match(source, /if\(!hasWalletShape\(a\)\)/);
const guard = source.indexOf('walletField.length() > 128 || genesisField.length() > 128');
assert.ok(guard >= 0 && guard < source.indexOf('walletField.getText().toString()'), 'Bound untrusted input before conversion');
const dir = mkdtempSync(join(tmpdir(), 'oth-portfolio-'));
try {
  const path = join(dir, 'PortfolioCheck.java');
  writeFileSync(path, `class PortfolioCheck {
  ${method[0]}
  static void expect(String s, boolean expected) {
      if (hasWalletShape(s) != expected) throw new AssertionError("Invalid format decision");
  }
  public static void main(String[] args) {
      String a = "OTHHbLt3DaLsDmQlAnJbCqMeScNqPkP25hTrFiXxBuFwFfGqVkEvAhA7CkDfN";
      String b = "OTH752AkS6eNjDiZl46M46mDxMe6M5a5FbC55uKrTg2FbXe6MjTyK3qGrLlQg";
      expect(a,true); expect(b,true); expect(null,false); expect("",false);
      expect(a.substring(1),false); expect(a+"A",false);
      expect(a.toUpperCase(java.util.Locale.ROOT),false);
      expect(a.toLowerCase(java.util.Locale.ROOT),false);
      expect("X"+a.substring(1),false);
      expect("OTH"+"a".repeat(1_000_000),false);
      for (int i=3; i<a.length(); i++) {
          for (char c : new char[]{'0','1','8','9',' ','-','_',0,10,0x00e9,0x041e}) {
              expect(a.substring(0,i)+c+a.substring(i+1),false);
          }
      }
      for (char c : "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz234567".toCharArray()) {
          expect(a.substring(0,54)+c+a.substring(55),"AQaq".indexOf(c)>=0);
      }
  }
}`);
  execFileSync('java', [path], {cwd:dir, stdio:'inherit', timeout:60_000});
  console.log('Portfolio address shape and input bounds passed.');
} finally {
  rmSync(dir, {recursive:true, force:true});
}
