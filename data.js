// 全部为虚构演示数据
let _s=7;const rnd=()=>{_s=(_s*9301+49297)%233280;return _s/233280};const pick=a=>a[Math.floor(rnd()*a.length)];
const SUR="王李张刘陈杨黄赵吴周徐孙马朱胡郭何林罗梁".split("");const GN=["总","经理","老板","女士","先生","主任"];
const CO=["佛山悦动文旅","清远山水乐园","肇庆星湖度假村","韶关丹霞研学营","江门侨乡古镇","广州云栖酒店管理","东莞潮玩城","中山海韵温泉","惠州南岸露营地","珠海渔港夜市","深圳鹿鸣科技","汕头潮味食品","梅州客家围屋景区","湛江海角文旅","茂名荔乡农庄","揭阳玉器城","阳江海陵岛度假","河源万绿湖游船","云浮石艺小镇","潮州古城文创"];
const PROD=["票务系统","电商商城","多业态系统","软件定制开发","引流线索(代运营)"];
const SALES=["林晓彤","郑浩然","苏雨晴","黄子轩"];
const phone=()=>"1"+pick(["35","38","39","58","86","77","59"])+"****"+String(1000+Math.floor(rnd()*8999));
const TASKS=[
 {id:"T2412-018",name:"粤北景区票务系统·冬季促销邀约",prod:"票务系统",script:"景区票务V3（大模型）",line:"广州-700号段线路A",status:"进行中",total:12000,called:8640,conn:31.2,ab:6.1,wx:412,start:"12-08 09:30"},
 {id:"T2412-017",name:"珠三角餐饮商家·电商商城开店",prod:"电商商城",script:"商城开店V2",line:"深圳-95号段线路B",status:"进行中",total:8000,called:3120,conn:28.4,ab:4.8,wx:118,start:"12-09 10:00"},
 {id:"T2412-016",name:"文旅综合体·多业态收银一体化",prod:"多业态系统",script:"多业态V1",line:"广州-700号段线路A",status:"已暂停",total:5000,called:2210,conn:26.9,ab:5.5,wx:73,start:"12-06 14:00"},
 {id:"T2412-015",name:"【代运营】某装修公司·意向客户筛选",prod:"引流线索(代运营)",script:"装修引流·客户方授权",line:"佛山-线路C",status:"已完成",total:20000,called:20000,conn:33.5,ab:3.9,wx:0,start:"12-01 09:00"},
 {id:"T2412-014",name:"中小企业·小程序/APP定制需求挖掘",prod:"软件定制开发",script:"定制开发V2",line:"深圳-95号段线路B",status:"已完成",total:6000,called:6000,conn:29.7,ab:3.2,wx:96,start:"11-28 10:00"},
 {id:"T2412-019",name:"老客户回访·票务系统续费",prod:"票务系统",script:"续费回访V1",line:"广州-700号段线路A",status:"待启动",total:1800,called:0,conn:0,ab:0,wx:0,start:"12-11 09:30"}];
const INTENTS=["A","B","C","D"];
const CALLS=Array.from({length:40},(_,i)=>{const it=i<6?"A":i<14?"B":i<26?"C":"D";const t=pick(TASKS.slice(0,5));return{id:"C"+(98210-i),name:pick(SUR)+pick(GN),co:pick(CO),phone:phone(),task:t.name,prod:t.prod,intent:it,dur:it==="D"?Math.floor(rnd()*15+3):Math.floor(rnd()*140+35),rounds:it==="D"?1+Math.floor(rnd()*2):3+Math.floor(rnd()*7),time:"12-10 "+String(9+Math.floor(i/5)).padStart(2,"0")+":"+String(Math.floor(rnd()*59)).padStart(2,"0"),wx:it==="A"?"已同意加微":it==="B"?pick(["已同意加微","待确认"]):"—",result:it==="D"?pick(["秒挂","明确拒绝","空号/停机","忙音"]):it==="C"?pick(["需要再考虑","让发资料","暂无预算"]):pick(["约演示","询价","要求加微信","要求回电"])}});
const LEADS=Array.from({length:28},(_,i)=>{const it=i<8?"A":i<20?"B":"C";return{id:"L"+(30500+i),name:pick(SUR)+pick(GN),co:pick(CO),phone:phone(),prod:pick(PROD.slice(0,4)),intent:it,stage:pick(it==="A"?["已加微","需求确认","方案报价","赢单"]:["新线索","已加微","需求确认"]),owner:pick(SALES),source:pick(["AI外呼","AI外呼","AI外呼","表单","转介绍"]),score:it==="A"?80+Math.floor(rnd()*19):it==="B"?60+Math.floor(rnd()*20):35+Math.floor(rnd()*25),budget:pick(["3-5万","5-10万","10-30万","30万+","未透露"]),last:"12-"+String(1+Math.floor(rnd()*9)).padStart(2,"0")+" "+String(9+Math.floor(rnd()*9)).padStart(2,"0")+":"+String(Math.floor(rnd()*59)).padStart(2,"0")}});
const SESS=[
 {id:1,name:"王总 · 清远山水乐园",tag:"A",prod:"票务系统",ai:true,unread:2,time:"17:42",last:"那你们这个系统支持抖音团购核销吗？",msgs:[["sys","通过「获客链接」添加 · 来源：外呼任务 T2412-018 · 意向A"],["ai","王总您好，我是趣买票的AI顾问小趣😊 刚才电话里您提到景区旺季排队严重，我先给您发一份《景区票务系统方案》，您看下～"],["ai","[文件] 景区票务系统方案V3.pdf"],["cu","收到，我们现在用的是纸质票+美团"],["ai","明白。我们系统支持线上售票、闸机扫码核销、分时预约，并能对接美团/抖音等渠道统一核销对账。请问贵景区日均客流大概多少人？"],["cu","平时一两千，节假日上万"],["cu","那你们这个系统支持抖音团购核销吗？"]]},
 {id:2,name:"李经理 · 东莞潮玩城",tag:"B",prod:"多业态系统",ai:true,unread:0,time:"17:20",last:"AI：好的，已为您预约周五下午3点线上演示",msgs:[["sys","通过手机号搜索添加 · 来源：外呼任务 T2412-016 · 意向B"],["cu","你们多业态是怎么收费的"],["ai","李经理您好，多业态系统按门店/业态模块组合报价，标准版一般在X万元起（演示数据）。方便约个20分钟线上演示吗？"],["cu","周五下午可以"],["ai","好的，已为您预约周五下午3点线上演示，会议链接稍后发您，届时由我们的方案顾问郑浩然为您讲解。"]]},
 {id:3,name:"张女士 · 汕头潮味食品",tag:"A",prod:"电商商城",ai:false,unread:1,time:"16:58",last:"我想直接跟你们负责人谈",msgs:[["sys","AI 识别到「要求人工」，已自动转人工 · 分配给 苏雨晴"],["cu","我们想做一个自己的线上商城，卖腊味礼盒"],["ai","好的张女士，请问您目前在哪些平台销售？是否需要小程序+分销功能？"],["cu","我想直接跟你们负责人谈"]]},
 {id:4,name:"刘先生 · 深圳鹿鸣科技",tag:"B",prod:"软件定制开发",ai:true,unread:0,time:"15:31",last:"AI：需求文档模板已发送，您填好发我即可",msgs:[["cu","我们要做一个设备巡检的小程序"],["ai","明白，请问大概有多少个设备点位、需要对接哪些系统？我发您一个需求模板，填好后我们48小时内给出初步报价。"],["ai","需求文档模板已发送，您填好发我即可"]]},
 {id:5,name:"陈主任 · 梅州客家围屋景区",tag:"C",prod:"票务系统",ai:true,unread:0,time:"昨天",last:"明年再说吧",msgs:[["ai","陈主任您好，我是趣买票AI顾问，电话里您说想了解电子票，这是我们的案例集。"],["cu","明年再说吧"],["ai","好的，不打扰您～ 春节前我们有景区数字化免费诊断活动，到时再提醒您。"]]},
 {id:6,name:"周老板 · 珠海渔港夜市",tag:"B",prod:"多业态系统",ai:true,unread:0,time:"昨天",last:"夜市摊位收银能统一管吗",msgs:[["cu","夜市摊位收银能统一管吗"],["ai","可以的，多业态系统支持摊位一码收款、统一结算分账和经营报表。请问大概有多少摊位？"]]}];
const PACKS=[
 {id:"P01",name:"本地生活商家·有意向开店(B级)",ind:"零售/餐饮",price:38,stock:1260,sold:860,rule:"接通>30s且明确表达兴趣，同意被服务商联系"},
 {id:"P02",name:"装修需求·近3个月(A级)",ind:"家装",price:120,stock:214,sold:530,rule:"有明确装修时间与面积，同意回电"},
 {id:"P03",name:"中小企业·软件/小程序需求(A级)",ind:"企业服务",price:150,stock:96,sold:188,rule:"有明确需求与预算区间"},
 {id:"P04",name:"教育培训·家长咨询(B级)",ind:"教育",price:45,stock:0,sold:1020,rule:"主动询问课程，同意加微信"}];
const AGENTS=[
 {name:"粤西渠道·湛江某科技",lvl:"金牌代理",rate:"30%",leads:1840,gmv:"¥86,400",settle:"¥25,920",st:"正常"},
 {name:"客户A·某装修公司",lvl:"线索采购客户",rate:"—",leads:530,gmv:"¥63,600",settle:"预充值余额 ¥12,000",st:"正常"},
 {name:"个人推广员·小黄",lvl:"推广员",rate:"15%",leads:210,gmv:"¥9,450",settle:"¥1,418",st:"正常"},
 {name:"客户B·某教育机构",lvl:"线索采购客户",rate:"—",leads:1020,gmv:"¥45,900",settle:"余额不足 ¥380",st:"预警"}];
const LINES=[
 {name:"广州-700号段线路A",type:"700号段(号码保护试点)",conc:60,used:42,conn:31.2,price:"0.15元/分钟",health:96,st:"正常"},
 {name:"深圳-95号段线路B",type:"95/96 企业号段",conc:40,used:18,conn:28.4,price:"0.16元/分钟",health:91,st:"正常"},
 {name:"佛山-线路C",type:"固话(SIP中继)",conc:30,used:0,conn:22.0,price:"0.12元/分钟",health:72,st:"投诉预警"},
 {name:"自备线路-SIP",type:"企业自有SIP",conc:20,used:0,conn:0,price:"自付",health:0,st:"未接入"}];
