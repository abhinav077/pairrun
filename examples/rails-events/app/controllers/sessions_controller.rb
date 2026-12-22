class SessionsController < ApplicationController
  def new
  end

  def create
    user = User.authenticate_by(params.permit(:email, :password))
    if user
      reset_session
      session[:user_id] = user.id
      redirect_to my_events_path
    else
      flash.now[:alert] = "Wrong email or password."
      render :new, status: :unprocessable_entity
    end
  end
end
