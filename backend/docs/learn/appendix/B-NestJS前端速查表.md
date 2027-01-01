# 附录 B · NestJS 前端速查表

> 给前端工程师的后端概念翻译。每一节左边是你熟悉的东西，右边是 NestJS 对应物，配最小代码。
> 建议在第 01 章遇到陌生装饰器时回来查，不必一次读完。

---

## 1. 总览对照表

| NestJS | 前端世界最接近的东西 | 一句话 |
|---|---|---|
| `@Module` | Angular Module / Vue 插件注册 / 依赖容器边界 | 把一组功能打包登记给框架 |
| `@Injectable()` Service | Pinia store / React context value / composable | 可被注入的单例对象，放业务逻辑 |
| `@Controller` + `@Get/@Post` | 路由表（vue-router / Express router） | URL → 处理函数的映射 |
| `@Body/@Query/@Param` | 表单 values / useSearchParams / route.params | 从请求里取数据 |
| Guard | vue-router `beforeEach` / 路由保护组件 | 决定"这个请求能不能进来" |
| Pipe | zod/yup 表单校验 + 类型转换 | 进入处理函数前校验/转换参数 |
| Interceptor | axios 拦截器 | 请求前后统一加工（改返回、计时、包装） |
| Exception Filter | axios 响应错误拦截器 / 全局错误边界 | 统一格式的错误响应 |
| DTO | TS interface + 运行时校验规则 | 入参的"形状 + 规则" |
| Entity / Schema | 带 ORM 的 Model（类似带数据映射的类型） | 数据库表/集合的代码描述 |
| Repository / EntityManager | 数据访问层（比直接 fetch 更结构化） | 操作数据库的对象 |
| 生命周期 `OnModuleInit` | `onMounted` / `useEffect` | 模块初始化时执行 |

---

## 2. Module：功能的容器

```ts
// document.module.ts
@Module({
  imports: [MongooseModule.forFeature([...])], // 我依赖的其他模块/东西
  controllers: [DocumentController],           // 我提供哪些路由
  providers: [DocumentService],                // 我容器里有哪些可注入对象
  exports: [DocumentService],                  // 哪些允许别的模块用
})
export class DocumentModule {}
```

前端类比：像一个 Vue 插件 `install(app)`，在里面注册全局组件和 store；不同的是 NestJS 容器会管理这些对象的创建和依赖关系。

`AppModule` 是根模块，所有功能模块在这里"安装"：

```ts
@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true }), DocumentModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
```

---

## 3. 依赖注入：框架替你 new

```ts
// ❌ 自己 new：依赖链要自己管，无法替换（测试时尤其痛苦）
const service = new DocumentService(new EntityManager(), new Model(...));

// ✅ 声明需要什么，框架注入单例
@Injectable()
class DocumentService {
  constructor(
    @InjectEntityManager() private readonly em: EntityManager,
    @InjectModel(DocumentContent.name) private readonly contentModel: Model<...>,
  ) {}
}
```

类比 Vue：

```js
// 祖先 provide 一个东西，后代 inject 直接用，不关心它怎么来的
app.provide('store', createStore())
const store = inject('store')
```

NestJS 把这个模式用到整个后端：谁在 `providers` 里登记，谁就能被构造函数"点菜式"注入。默认每个 provider 是**应用级单例**（类似全局唯一的 Pinia store）。

---

## 4. Controller：声明式路由

```ts
@Controller('documents')          // 这个类所有路径以 /documents 开头
export class DocumentController {
  constructor(private readonly documentService: DocumentService) {}

  @Post()
  create(@Body() dto: CreateDocumentDto) {
    return this.documentService.create(dto);  // 返回值自动序列化成 JSON
  }

  @Get()
  findAll(@Query() query: QueryDocumentDto) {
    return this.documentService.findAll(query);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.documentService.findOne(id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateDocumentDto) {
    return this.documentService.update(id, dto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.documentService.remove(id);
  }
}
```

对照前端路由：`@Get(':id')` 相当于 `path: '/documents/:id'`，`@Param('id')` 相当于 `useRoute().params.id`。区别是这些装饰器在**服务端**把参数直接取好传进方法。

返回任意对象/数组，NestJS 自动 `JSON.stringify` 并设置状态码 200（POST 默认 201）。

---

## 5. Pipe：入口校验与转换

全局挂一个 ValidationPipe，等于给所有接口统一加了一道 zod 校验：

```ts
// main.ts
app.useGlobalPipes(
  new ValidationPipe({
    whitelist: true,              // 剥离 DTO 未声明的字段
    forbidNonWhitelisted: true,   // 多传字段直接 400
    transform: true,              // 普通对象 → DTO 实例，query 字符串 → number 等
  }),
);
```

```ts
class QueryDocumentDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number = 1;              // "1"（string）→ 1（number），非法就 400
}
```

前端类比：

```ts
// 同样的心智，只不过发生在服务端入口
const parsed = z.object({ page: z.coerce.number().int().min(1).default(1) }).parse(query)
```

常用校验装饰器（class-validator）：`@IsString @IsInt @IsBoolean @IsEnum @IsOptional @IsEmail @Min @Max @IsArray @ValidateNested`。

---

## 6. Guard：后端的路由守卫

```ts
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {}   // 没带 token → 401

@Injectable()
export class RolesGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const user = ctx.switchToHttp().getRequest().user;
    return user.roles.includes('ADMIN');   // 权限不够 → 403
  }
}

// 使用：贴在 controller 或单个方法上
@UseGuards(JwtAuthGuard, RolesGuard)
@Post()
create(...) { ... }
```

完全对应你熟悉的：

```js
router.beforeEach((to) => {
  if (to.meta.requiresAuth && !isLoggedIn()) return '/login'
})
```

区别：Guard 返回 false 时 NestJS 自动抛 403；Guard 里还能把解析出的用户挂到 `request.user` 供后续使用。

自定义装饰器常和 Guard 搭档（把"需要什么角色"写成元数据，Guard 读出来判断）：

```ts
@Get() @Roles('ADMIN')
secret() { ... }
```

---

## 7. Interceptor & Exception：统一横切逻辑

```ts
// 响应拦截器 ≈ axios response 拦截器
@Injectable()
class TransformInterceptor implements NestInterceptor {
  intercept(ctx: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(map((data) => ({ code: 0, data }))); // 统一包一层
  }
}

// 抛异常 ≈ 前端 throw，但 NestJS 自动转成对应 HTTP 响应
throw new NotFoundException('Document not found');   // → 404 + 标准 JSON
throw new BadRequestException('status invalid');     // → 400
throw new ForbiddenException();                      // → 403
```

---

## 8. 装饰器/反射为什么能生效

NestJS 大量依赖装饰器，本质是给类/方法/属性**附加元数据**，框架运行时读这些元数据做装配。TypeScript 需要在 tsconfig 打开两个开关（脚手架默认已开）：

```jsonc
{
  "compilerOptions": {
    "experimentalDecorators": true,   // 启用装饰器语法
    "emitDecoratorMetadata": true     // 编译时把参数类型等信息写进元数据（DI 靠它识别构造函数依赖类型）
  }
}
```

`emitDecoratorMetadata` 解释了为什么构造函数里**只写类型注解**（`private readonly service: DocumentService`），NestJS 就知道要注入哪个类——类型信息在运行时通过元数据暴露出来了。

> 注：这是 TS 的"实验性装饰器"（NestJS/TypeORM 当前用的）。它和 TC39 标准化后的新装饰器、以及前端常见的 `stage-3` 写法不是一回事，在 NestJS 项目里照本课程的写法即可。

---

## 9. 异步：全是 Promise

Service 方法几乎都返回 Promise，直接 async/await，没有框架魔法：

```ts
async findOne(id: string) {
  const doc = await this.em.findOne(DocumentEntity, { where: { id } });
  if (!doc) throw new NotFoundException();
  return doc;
}
```

NestJS 内部响应式能力基于 RxJS（Interceptor 里会见到 `pipe/map`），但业务代码你**基本不需要主动写 RxJS**，当成 async 函数写就行。

---

## 10. 配置：ConfigService 读 env

```ts
ConfigModule.forRoot({ isGlobal: true });   // 加载根目录 .env

// 任意 service 里注入读取
constructor(private config: ConfigService) {
  const host = this.config.get<string>('POSTGRES_HOST', 'localhost');
}
```

类比前端 `import.meta.env.VITE_XXX`，区别是在服务端读、且默认不暴露给浏览器。

---

## 11. 一个请求穿过框架的完整顺序

```
请求
 → 中间件 middleware（express 风格，本课程基本不用手写）
 → Guard（能不能进：认证/授权）
 → Interceptor（进入前）
 → Pipe（参数校验/转换）
 → Controller 方法
 → Service（业务/数据库）
 → Interceptor（返回前，可包装结果）
 → 异常过滤器（若抛错，转成错误响应）
响应
```

记住这条链，后面第 07~09 章加认证、权限时你就清楚每个零件装在哪。
