const assert=require("node:assert/strict");
const {departure}=require("./math.js");
const cases=[[540,8,9,"average",1081],[540,8,9,"today",1088],[540,420,9,"average",1127],[540,420,9,"today",1320],[540,240,9,"today",1320],[540,-480,9,"today",900],[540,-120,9,"average",1067],[600,8,1,"average",1148],[600,8,1,"today",1148],[540,0,9,"average",1080]];
for(const [s,g,d,m,e] of cases) assert.equal(departure(s,g,d,m).end,e);
assert.equal(departure(540,420,9,"today").remaining,180);
assert.equal(departure(540,0,9,"today",90).end,1110);
console.log("12 assertions passed");
