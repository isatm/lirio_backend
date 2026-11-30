import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';

import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';

import { User, UserDocument } from './schema/user.schema.js';
import { RegisterUserDto } from './dto/register_dto.js';
import { CreateUserDto } from './dto/create_user.dto.js';
import { UpdateUserDto } from './dto/update_user.dto.js';

import * as bcrypt from 'bcrypt';
import { LoginUserDto } from './dto/login_dto.js';

import { AuthService } from '../auth/auth.service.js';
import { PostsService } from '../posts/posts.service.js';
import {
  CloudinaryService,
  type UploadedImage,
} from '../posts/cloudinary/cloudinary.service.js';
import { FollowsService } from '../follows/follows-service/follows.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';

export type ProfileImageKind = 'avatar' | 'banner';

@Injectable()
export class UsersService {
  constructor(
    @InjectModel(User.name)
    private readonly userModel: Model<UserDocument>,
    private readonly authService: AuthService,
    private readonly postsService: PostsService,
    private readonly cloudinaryService: CloudinaryService,
    private readonly followsService: FollowsService,
    private readonly notificationsService: NotificationsService,
  ) {}

  async register(registerUserDto: RegisterUserDto) {
    const { email, user_name, password } = registerUserDto;

    const existingUser = await this.userModel.findOne({
      $or: [
        { email },
        { user_name },
      ],
    });

    if (existingUser) {
      throw new ConflictException(
        'El email o nombre de usuario ya está registrado',
      );
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await this.userModel.create({
      email,
      user_name,
      password: hashedPassword,
      bio: registerUserDto.bio ?? '',
      preferred_categories: registerUserDto.preferred_categories ?? [],
    });

    return {
      message: 'Usuario registrado correctamente',
      user: {
        id: user._id,
        email: user.email,
        user_name: user.user_name,
        bio: user.bio,
        avatar_url: user.avatar_url,
        banner_url: user.banner_url,
        banner_color: user.banner_color,
        preferred_categories: user.preferred_categories,
      },
    };
  }

async login(loginUserDto: LoginUserDto) {
  const { email, password } = loginUserDto;

  const user = await this.userModel.findOne({ email });

  if (!user) {
    throw new UnauthorizedException(
      'Email o contraseña incorrectos',
    );
  }

  const passwordCorrect = await bcrypt.compare(
    password,
    user.password,
  );

  if (!passwordCorrect) {
    throw new UnauthorizedException(
      'Email o contraseña incorrectos',
    );
  }

  user.last_login = new Date();
  await user.save();

  const accessToken = this.authService.generateToken({
    id: user._id.toString(),
    email: user.email,
    user_name: user.user_name,
    role: user.role,
  });

  return {
    message: 'Inicio de sesión exitoso',
    access_token: accessToken,
    user: {
      id: user._id,
      email: user.email,
      user_name: user.user_name,
      role: user.role,
      bio: user.bio,
      avatar_url: user.avatar_url,
      banner_url: user.banner_url,
      banner_color: user.banner_color,
      preferred_categories: user.preferred_categories,
    },
  };
}

  async findAll() {
    return this.userModel.find().select('-password -push_token');
  }
  
  async findPublicProfile(id: string) {
  const user = await this.userModel
    .findById(id)
    .select('user_name bio avatar_url banner_url'); // solo lo que se necesita mostrar

  if (!user) {
    throw new NotFoundException('Usuario no encontrado');
  }

  return user;
}

  /** Busca cuentas por nombre de usuario, correo o bio, ordenadas por relevancia. */
  async search(q: string, limit?: number) {
    const term = q.trim();
    const size = Math.min(Math.max(limit ?? 10, 1), 20);

    if (!term) {
      return [];
    }

    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const startsWithRegex = new RegExp(`^${escaped}`, 'i');
    const containsRegex = new RegExp(escaped, 'i');

    return this.userModel.aggregate([
      {
        $match: {
          role: 'USER',
          $or: [
            { user_name: containsRegex },
            { email: containsRegex },
            { bio: containsRegex },
          ],
        },
      },
      {
        $addFields: {
          score: {
            $cond: [
              // Prioridad 1: user_name empieza exactamente con la query
              { $regexMatch: { input: '$user_name', regex: startsWithRegex } },
              3,
              {
                $cond: [
                  // Prioridad 2: user_name contiene la query
                  { $regexMatch: { input: '$user_name', regex: containsRegex } },
                  2,
                  // Prioridad 3: coincide solo en email o bio
                  1,
                ],
              },
            ],
          },
        },
      },
      { $sort: { score: -1, user_name: 1 } },
      { $limit: size },
      { $project: { password: 0, push_token: 0 } },
    ]);
  }

  /**
   * Cuentas sugeridas: primero algunas de las cuentas que el usuario ya sigue,
   * luego las que comparten categorías preferidas con él (máximo 4) y se
   * completa con cuentas aleatorias.
   */
  async suggestions(limit: number, currentUserId?: string) {
    const size = Math.min(Math.max(limit, 1), 20);

    let followed: any[] = [];
    let matched: any[] = [];
    let currentObjectId: Types.ObjectId | null = null;

    if (currentUserId) {
      currentObjectId = new Types.ObjectId(currentUserId);
    }

    // Fase 0: cuentas que ya sigue, elegidas al azar para que roten entre
    // recargas en lugar de repetirse siempre las mismas.
    if (currentObjectId) {
      const followedIds = await this.followsService.listFollowingIds(
        currentObjectId.toString(),
      );

      if (followedIds.length > 0) {
        followed = await this.userModel.aggregate([
          {
            $match: {
              role: 'USER',
              _id: { $in: followedIds.map((id) => new Types.ObjectId(id)) },
            },
          },
          { $sample: { size: Math.min(size, 2) } },
          { $project: { password: 0, push_token: 0 } },
        ]);
      }
    }

    const followedSampleIds = followed.map((user) => user._id);
    const prefCount = Math.max(
      Math.min(size, 4) - followedSampleIds.length,
      0,
    );

    // Fase 1: afinidad por categorías preferidas.
    if (currentObjectId && prefCount > 0) {
      const current = await this.userModel
        .findById(currentObjectId)
        .select('preferred_categories');

      const preferred = current?.preferred_categories ?? [];

      if (preferred.length > 0) {
        matched = await this.userModel.aggregate([
          {
            $match: {
              role: 'USER',
              _id: { $ne: currentObjectId, $nin: followedSampleIds },
              preferred_categories: { $in: preferred },
            },
          },
          {
            $addFields: {
              matches: {
                $size: {
                  $setIntersection: ['$preferred_categories', preferred],
                },
              },
            },
          },
          { $sort: { matches: -1, createdAt: -1 } },
          { $limit: prefCount },
          { $project: { password: 0, push_token: 0 } },
        ]);
      }
    }

    const matchedIds = matched.map((user) => user._id);

    // Fase 2: relleno aleatorio.
    const random = await this.userModel.aggregate([
      {
        $match: {
          role: 'USER',
          ...(currentObjectId
            ? {
                _id: {
                  $nin: [currentObjectId, ...followedSampleIds, ...matchedIds],
                },
              }
            : {}),
        },
      },
      {
        $sample: {
          size: Math.max(
            size - followedSampleIds.length - matchedIds.length,
            0,
          ),
        },
      },
      { $project: { password: 0, push_token: 0 } },
    ]);

    return [...followed, ...matched, ...random].slice(0, size);
  }

  async findOne(id: string) {
    return this.userModel.findById(id).select('-password -push_token');
  }

  /** El administrador crea cuentas con el rol que elija. */
  async createByAdmin(createUserDto: CreateUserDto) {
    const { email, user_name, password, role } = createUserDto;

    await this.ensureCredentialsFree(email, user_name);

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await this.userModel.create({
      email: email.toLowerCase(),
      user_name: user_name.trim(),
      password: hashedPassword,
      role,
    });

    return {
      message: 'Usuario creado correctamente',
      user: {
        id: user._id,
        email: user.email,
        user_name: user.user_name,
        role: user.role,
      },
    };
  }

  async update(id: string, data: UpdateUserDto) {
    const conditions: Record<string, string>[] = [];

    if (data.email) {
      conditions.push({ email: data.email });
    }

    if (data.user_name) {
      conditions.push({ user_name: data.user_name });
    }

    if (conditions.length > 0) {
      const existing = await this.userModel.findOne({
        $or: conditions,
        _id: { $ne: id },
      });

      if (existing) {
        throw new ConflictException(
          'El email o nombre de usuario ya está registrado',
        );
      }
    }

    const update: Partial<User> = {};

    if (data.user_name !== undefined) {
      update.user_name = data.user_name.trim();
    }

    if (data.email !== undefined) {
      update.email = data.email.toLowerCase();
    }

    if (data.role !== undefined) {
      update.role = data.role;
    }

    return this.userModel
      .findByIdAndUpdate(id, update, {
        new: true,
        runValidators: true,
      })
      .select('-password -push_token');
  }

  /** Verifica que el email o el nombre de usuario no estén en uso. */
  private async ensureCredentialsFree(email?: string, userName?: string) {
    const conditions: Record<string, string>[] = [];

    if (email) {
      conditions.push({ email: email.toLowerCase() });
    }

    if (userName) {
      conditions.push({ user_name: userName.trim() });
    }

    if (conditions.length === 0) {
      return;
    }

    const existing = await this.userModel.findOne({ $or: conditions });

    if (existing) {
      throw new ConflictException(
        'El email o nombre de usuario ya está registrado',
      );
    }
  }

  async updateProfile(
    id: string,
    data: {
      user_name?: string;
      email?: string;
      bio?: string;
      banner_color?: string;
    },
  ) {
    const conditions: Record<string, string>[] = [];

    if (data.email) {
      conditions.push({ email: data.email });
    }

    if (data.user_name) {
      conditions.push({ user_name: data.user_name });
    }

    if (conditions.length > 0) {
      const existing = await this.userModel.findOne({
        $or: conditions,
        _id: { $ne: id },
      });

      if (existing) {
        throw new ConflictException(
          'El email o nombre de usuario ya está registrado',
        );
      }
    }

    const update: Partial<User> = {};

    if (data.user_name !== undefined) {
      update.user_name = data.user_name;
    }

    if (data.email !== undefined) {
      update.email = data.email;
    }

    if (data.bio !== undefined) {
      update.bio = data.bio;
    }

    if (data.banner_color !== undefined) {
      // Un color de portada sustituye a la foto: la borra de Cloudinary y
      // deja el registro sin banner_url para que pase a verse el color.
      const current = await this.userModel
        .findById(id)
        .select('banner_public_id');

      if (current?.banner_public_id) {
        await this.cloudinaryService.destroyImage(current.banner_public_id);
      }

      update.banner_color = data.banner_color;
      update.banner_url = '';
      update.banner_public_id = '';
    }

    const user = await this.userModel
      .findByIdAndUpdate(id, update, {
        new: true,
        runValidators: true,
      })
      .select('-password -push_token');

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    return user;
  }

  /** Guarda la foto de perfil o el banner y borra la anterior de Cloudinary. */
  async setProfileImage(
    id: string,
    kind: ProfileImageKind,
    image: UploadedImage | null,
  ) {
    const urlField = kind === 'avatar' ? 'avatar_url' : 'banner_url';
    const publicIdField =
      kind === 'avatar' ? 'avatar_public_id' : 'banner_public_id';

    const user = await this.userModel.findById(id);

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    const previousPublicId = user[publicIdField];

    user[urlField] = image?.url ?? '';
    user[publicIdField] = image?.publicId ?? '';

    // Al subir una foto de portada se descarta el color elegido antes.
    if (kind === 'banner') {
      user.banner_color = '';
    }

    await user.save();

    if (previousPublicId && previousPublicId !== image?.publicId) {
      await this.cloudinaryService.destroyImage(previousPublicId);
    }

    return this.userModel.findById(id).select('-password -push_token');
  }

  /** Guarda el token del teléfono; null lo borra (el usuario apagó los avisos). */
  async updatePushToken(id: string, token: string | null) {
    if (token) {
      // Un teléfono pertenece a una sola cuenta: se le quita a cualquier otra
      // que lo tuviera registrado antes.
      await this.userModel.updateMany(
        { push_token: token, _id: { $ne: id } },
        { $set: { push_token: '' } },
      );
    }

    await this.userModel.updateOne(
      { _id: id },
      { $set: { push_token: token ?? '' } },
    );

    return {
      message: token
        ? 'Notificaciones push activadas'
        : 'Notificaciones push desactivadas',
    };
  }

  async updatePassword(id: string, newPassword: string) {
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    await this.userModel.findByIdAndUpdate(id, {
      password: hashedPassword,
    });

    return {
      message: 'Contraseña actualizada correctamente',
    };
  }

  async removeAccount(id: string) {
    const user = await this.userModel
      .findById(id)
      .select('avatar_public_id banner_public_id');

    if (user?.avatar_public_id) {
      await this.cloudinaryService.destroyImage(user.avatar_public_id);
    }

    if (user?.banner_public_id) {
      await this.cloudinaryService.destroyImage(user.banner_public_id);
    }

    // Los posts y los seguidores se borran dentro de remove.
    return this.remove(id);
  }

  async remove(id: string) {
    const user = await this.userModel.findById(id);

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    await this.postsService.removeAllByUser(id);
    // Quita las relaciones donde el usuario seguía o era seguido.
    await this.followsService.removeAllByUser(id);
    // Quita avisos donde era destinatario o remitente.
    await this.notificationsService.removeAllByUser(id);
    await this.userModel.findByIdAndDelete(id);

    return {
      message: 'Usuario eliminado correctamente',
    };
  }

}